import { afterEach, beforeEach, describe, it } from 'node:test';
import { deepStrictEqual, rejects, strictEqual, throws } from 'node:assert';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { KubeConfig } from './config.js';
import { Cluster, Context, User } from './config_types.js';
import { Watch } from './watch.js';
import { IncomingMessage, ServerResponse, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { deferred } from './test/deferred.js';

const server = 'https://foo.company.com';

const fakeConfig: {
    clusters: Cluster[];
    contexts: Context[];
    users: User[];
} = {
    clusters: [
        {
            name: 'cluster',
            server,
        } as Cluster,
    ],
    contexts: [
        {
            cluster: 'cluster',
            user: 'user',
        } as Context,
    ],
    users: [
        {
            name: 'user',
        } as User,
    ],
};

describe('Watch', () => {
    let mockAgent: MockAgent;
    let originalDispatcher: Dispatcher;

    beforeEach(() => {
        originalDispatcher = getGlobalDispatcher();
        mockAgent = new MockAgent();
        setGlobalDispatcher(mockAgent);
        mockAgent.disableNetConnect();
    });

    afterEach(async () => {
        await mockAgent.close();
        setGlobalDispatcher(originalDispatcher);
    });

    it('should construct correctly', () => {
        const kc = new KubeConfig();
        new Watch(kc);
    });

    it('should default requestTimeoutMs to 90 seconds', () => {
        const watch = new Watch(new KubeConfig());
        strictEqual(watch.requestTimeoutMs, 90_000);
        strictEqual(Watch.DEFAULT_REQUEST_TIMEOUT_MS, 90_000);
    });

    it('should accept a custom requestTimeoutMs', () => {
        const watch = new Watch(new KubeConfig(), { requestTimeoutMs: 120_000 });
        strictEqual(watch.requestTimeoutMs, 120_000);
    });

    it('should use the default when requestTimeoutMs is undefined', () => {
        const watch = new Watch(new KubeConfig(), { requestTimeoutMs: undefined });
        strictEqual(watch.requestTimeoutMs, 90_000);
    });

    for (const requestTimeoutMs of [0, -1, NaN, Infinity, -Infinity, 2 ** 31, '1000' as any]) {
        it(`should reject requestTimeoutMs ${typeof requestTimeoutMs === 'string' ? `'${requestTimeoutMs}'` : String(requestTimeoutMs)}`, () => {
            throws(() => new Watch(new KubeConfig(), { requestTimeoutMs }), RangeError);
        });
    }

    it('should accept the largest timeout setTimeout supports', () => {
        const watch = new Watch(new KubeConfig(), { requestTimeoutMs: 2 ** 31 - 1 });
        strictEqual(watch.requestTimeoutMs, 2 ** 31 - 1);
    });

    it('skips authentication and the request when the caller signal is already aborted', async (t) => {
        const kc = Object.assign(new KubeConfig(), fakeConfig);
        const auth = t.mock.method(kc, 'applySecurityAuthentication');
        const done = t.mock.fn();
        const signal = AbortSignal.abort();
        const controller = await new Watch(kc).watch('/pods', {}, () => {}, done, { signal });

        strictEqual(auth.mock.callCount(), 0);
        strictEqual(controller.signal.aborted, true);
        strictEqual(done.mock.callCount(), 1);
        strictEqual(done.mock.calls[0].arguments[0], signal.reason);
    });

    it(
        'passes cancellation to pending authentication without sending a request',
        { timeout: 5000 },
        async (t) => {
            let requests = 0;
            const kc = await setupMockSystem(t, (_req, res) => {
                requests++;
                res.end();
            });
            const started = deferred();
            const caller = new AbortController();
            const done = t.mock.fn();
            kc.applySecurityAuthentication = async (ctx) => {
                const signal = ctx.getSignal()!;
                const stopped = deferred();
                signal.addEventListener('abort', () => stopped.resolve(), { once: true });
                started.resolve();
                await stopped.promise;
                signal.throwIfAborted();
            };

            const pending = new Watch(kc).watch('/pods', {}, () => {}, done, { signal: caller.signal });
            await started.promise;
            caller.abort(new Error('stop watch'));
            const controller = await pending;
            strictEqual(controller.signal.aborted, true);
            strictEqual(requests, 0);
            strictEqual(done.mock.callCount(), 1);
            strictEqual(done.mock.calls[0].arguments[0], caller.signal.reason);
        },
    );

    it('cancels a request before the server sends headers', { timeout: 5000 }, async (t) => {
        const received = deferred();
        const closed = deferred();
        const kc = await setupMockSystem(t, (_req, res) => {
            res.once('close', () => closed.resolve());
            received.resolve();
        });
        const caller = new AbortController();
        const done = t.mock.fn();
        const pending = new Watch(kc).watch('/pods', {}, () => {}, done, { signal: caller.signal });
        await received.promise;
        caller.abort();
        await pending;
        await closed.promise;
        strictEqual(done.mock.callCount(), 1);
        strictEqual(done.mock.calls[0].arguments[0], caller.signal.reason);
    });

    it('cancels an established stream with the caller signal', { timeout: 5000 }, async (t) => {
        const closed = deferred();
        const kc = await setupMockSystem(t, (_req, res) => {
            res.once('close', () => closed.resolve());
            res.flushHeaders();
        });
        const caller = new AbortController();
        const finished = deferred();
        const reasons: unknown[] = [];
        const controller = await new Watch(kc).watch(
            '/pods',
            {},
            () => {},
            (err) => {
                reasons.push(err);
                finished.resolve();
            },
            { signal: caller.signal },
        );

        caller.abort(new Error('stop streaming'));
        await Promise.all([closed.promise, finished.promise]);
        strictEqual(controller.signal.aborted, true);
        deepStrictEqual(reasons, [caller.signal.reason]);
    });

    it('still rejects ordinary authentication failures without calling done', async (t) => {
        const kc = Object.assign(new KubeConfig(), fakeConfig);
        const error = new Error('authentication failed');
        kc.applySecurityAuthentication = async () => {
            throw error;
        };
        const done = t.mock.fn();
        await rejects(
            new Watch(kc).watch('/pods', {}, () => {}, done),
            (err) => err === error,
        );
        strictEqual(done.mock.callCount(), 0);
    });

    it('should handle error from request stream', async () => {
        const kc = new KubeConfig();
        const path = '/some/path/to/object?watch=true';
        const pool = mockAgent.get(fakeConfig.clusters[0].server);
        pool.intercept({ path, method: 'GET' }).reply(500, 'Error: some error');

        Object.assign(kc, fakeConfig);
        const watch = new Watch(kc);

        let doneCalled = false;
        let doneErr: any;

        await watch.watch(
            path,
            {},
            (_phase: string, _obj: string) => {},
            (err: any) => {
                doneCalled = true;
                doneErr = err;
            },
        );
        strictEqual(doneCalled, true);
        strictEqual(doneErr.toString(), 'Error: Internal Server Error');
        mockAgent.assertNoPendingInterceptors();
    });

    it('should not call watch done callback more than once', async (t) => {
        const obj1 = {
            type: 'ADDED',
            object: {
                foo: 'bar',
            },
        };

        const obj2 = {
            type: 'MODIFIED',
            object: {
                baz: 'blah',
            },
        };

        const path = '/some/path/to/object';

        let response: ServerResponse | undefined;
        const kc = await setupMockSystem(t, (_req, res) => {
            response = res;
            res.write(JSON.stringify(obj1) + '\n');
            res.write(JSON.stringify(obj2) + '\n');
        });
        const watch = new Watch(kc);

        const receivedTypes: string[] = [];
        const receivedObjects: string[] = [];
        let doneCalled = 0;
        let doneErr: any;

        const handledAllObjects = deferred();
        const done = deferred();

        await watch.watch(
            path,
            {
                a: 'b',
            },
            (phase: string, obj: string) => {
                receivedTypes.push(phase);
                receivedObjects.push(obj);
                if (receivedObjects.length === 2) {
                    handledAllObjects.resolve();
                }
            },
            (err: any) => {
                doneCalled += 1;
                doneErr = err;
                done.resolve();
            },
        );

        await handledAllObjects.promise;

        deepStrictEqual(receivedTypes, [obj1.type, obj2.type]);
        deepStrictEqual(receivedObjects, [obj1.object, obj2.object]);

        strictEqual(doneCalled, 0);
        response!.destroy();
        await done.promise;
        strictEqual(doneCalled, 1);
        strictEqual(doneErr?.name, 'TypeError');
        strictEqual(doneErr?.message, 'terminated');
    });

    it('should not call the done callback more than once on unexpected connection loss', async (t) => {
        // Create a server that accepts the connection and flushes headers, then
        // immediately destroys the connection (causing a "Premature close"
        // error).
        //
        // This reproduces a bug where AbortController.abort() inside
        // doneCallOnce could cause done() to be invoked twice.
        const kc = await setupMockSystem(t, (_req, res) => {
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Transfer-Encoding': 'chunked',
            });
            res.flushHeaders();
            res.destroy(); // Prematurely close the connection
        });
        const watch = new Watch(kc);

        let doneCalled = 0;
        const done = deferred();

        await watch.watch(
            '/some/path/to/object',
            {},
            () => {},
            () => {
                doneCalled += 1;
                done.resolve();
            },
        );

        await done.promise;
        strictEqual(doneCalled, 1);
    });

    it('should handle server errors correctly', async (t) => {
        const obj1 = {
            type: 'ADDED',
            object: {
                foo: 'bar',
            },
        };
        const path = '/some/path/to/object?watch=true';
        let response: ServerResponse | undefined;
        const kc = await setupMockSystem(t, (_req, res) => {
            response = res;
            res.write(JSON.stringify(obj1) + '\n');
        });
        const watch = new Watch(kc);

        const receivedTypes: string[] = [];
        const receivedObjects: string[] = [];
        const doneErr: any[] = [];

        const handledAllObjects = deferred();
        const done = deferred();

        await watch.watch(
            path,
            {},
            (phase: string, obj: string) => {
                receivedTypes.push(phase);
                receivedObjects.push(obj);
                if (receivedObjects.length === 1) {
                    handledAllObjects.resolve();
                }
            },
            (err: any) => {
                doneErr.push(err);
                done.resolve();
            },
        );

        await handledAllObjects.promise;

        deepStrictEqual(receivedTypes, [obj1.type]);
        deepStrictEqual(receivedObjects, [obj1.object]);

        strictEqual(doneErr.length, 0);

        const errIn = new Error('err');
        response!.destroy(errIn);

        await done.promise;

        strictEqual(doneErr.length, 1);
        strictEqual(doneErr[0]?.name, 'TypeError');
        strictEqual(doneErr[0]?.message, 'terminated');
    });

    it('should handle server side close correctly', async (t) => {
        const obj1 = {
            type: 'ADDED',
            object: {
                foo: 'bar',
            },
        };

        const kc = await setupMockSystem(t, (_req, res) => {
            res.write(JSON.stringify(obj1) + '\n');
            res.end();
        });
        const watch = new Watch(kc);

        const path = '/some/path/to/object?watch=true';

        const receivedTypes: string[] = [];
        const receivedObjects: string[] = [];
        const doneErr: any[] = [];

        const handledAllObjects = deferred();
        const done = deferred();

        await watch.watch(
            path,
            {},
            (phase: string, obj: string) => {
                receivedTypes.push(phase);
                receivedObjects.push(obj);
                if (receivedObjects.length === 1) {
                    handledAllObjects.resolve();
                }
            },
            (err: any) => {
                doneErr.push(err);
                done.resolve();
            },
        );

        await handledAllObjects.promise;

        deepStrictEqual(receivedTypes, [obj1.type]);
        deepStrictEqual(receivedObjects, [obj1.object]);
        strictEqual(doneErr.length, 0);

        await done.promise;

        strictEqual(doneErr.length, 1);
        strictEqual(doneErr[0], null);
    });

    it('should ignore JSON parse errors', async (t) => {
        const obj = {
            type: 'MODIFIED',
            object: {
                baz: 'blah',
            },
        };

        const kc = await setupMockSystem(t, (_req, res) => {
            res.write(JSON.stringify(obj) + '\n');
            res.write('{"truncated json\n');
            res.end();
        });
        const watch = new Watch(kc);

        const path = '/some/path/to/object?watch=true';

        const receivedTypes: string[] = [];
        const receivedObjects: string[] = [];

        const done = deferred();

        await watch.watch(
            path,
            {},
            (recievedType: string, recievedObject: string) => {
                receivedTypes.push(recievedType);
                receivedObjects.push(recievedObject);
            },
            () => {
                done.resolve();
            },
        );

        await done.promise;

        deepStrictEqual(receivedTypes, [obj.type]);
        deepStrictEqual(receivedObjects, [obj.object]);
    });

    it('should timeout when server takes too long to respond', async (t) => {
        const kc = await setupMockSystem(t, (_req: any, _res: any) => {
            // Don't respond - simulate a hanging server
        });
        const watch = new Watch(kc, { requestTimeoutMs: 10 });

        let doneErr: any;

        const done = deferred();

        await watch.watch(
            '/some/path/to/object',
            {},
            () => {
                throw new Error('Unexpected data received - timeout should have occurred before any data');
            },
            (err: any) => {
                doneErr = err;
                done.resolve();
            },
        );

        await done.promise;

        strictEqual(doneErr.name, 'TimeoutError');
    });

    it('should not timeout while the server keeps sending events', async (t) => {
        const eventCount = 12;
        const eventIntervalMs = 30;
        const requestTimeoutMs = 150;

        const kc = await setupMockSystem(t, (_req, res) => {
            let sent = 0;
            const interval = setInterval(() => {
                res.write(JSON.stringify({ type: 'ADDED', object: { name: `obj${sent}` } }) + '\n');
                sent += 1;
                if (sent === eventCount) {
                    clearInterval(interval);
                    res.end();
                }
            }, eventIntervalMs);
        });
        const watch = new Watch(kc, { requestTimeoutMs });

        const receivedObjects: any[] = [];
        let doneErr: any;

        const done = deferred();

        await watch.watch(
            '/some/path/to/object',
            {},
            (_phase: string, obj: any) => {
                receivedObjects.push(obj);
            },
            (err: any) => {
                doneErr = err;
                done.resolve();
            },
        );

        await done.promise;

        // The stream lived well past requestTimeoutMs because every event reset the timeout.
        strictEqual(receivedObjects.length, eventCount);
        strictEqual(doneErr, null);
    });

    it('should timeout when the server goes silent after connecting', async (t) => {
        const kc = await setupMockSystem(t, (_req, res) => {
            res.write(JSON.stringify({ type: 'ADDED', object: { name: 'obj' } }) + '\n');
            // Then stay silent forever.
        });
        const watch = new Watch(kc, { requestTimeoutMs: 100 });

        const receivedObjects: any[] = [];
        let doneErr: any;

        const done = deferred();

        await watch.watch(
            '/some/path/to/object',
            {},
            (_phase: string, obj: any) => {
                receivedObjects.push(obj);
            },
            (err: any) => {
                doneErr = err;
                done.resolve();
            },
        );

        await done.promise;

        deepStrictEqual(receivedObjects, [{ name: 'obj' }]);
        strictEqual(doneErr.name, 'TimeoutError');
    });

    it('should throw on empty config', async () => {
        const kc = new KubeConfig();
        const watch = new Watch(kc);

        const promise = watch.watch(
            '/some/path',
            {},
            () => {},
            () => {},
        );
        await rejects(promise);
    });
});

type TestContextWithAfter = {
    after: (fn: () => void) => void;
};

async function setupMockSystem(
    ctx: TestContextWithAfter | undefined,
    handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
    const server = createServer(handler);
    if (ctx?.after) {
        ctx.after(() => {
            try {
                server.close();
            } catch {
                // Ignore errors during server close.
            }
        });
    }
    const port = await new Promise<number>((resolve) => {
        server.listen(0, () => {
            resolve((server.address() as AddressInfo).port);
        });
    });
    const kc = new KubeConfig();
    kc.loadFromClusterAndUser(
        {
            name: 'cluster',
            server: `http://localhost:${port}`,
            skipTLSVerify: true,
        },
        {
            name: 'user',
        },
    );
    return kc;
}
