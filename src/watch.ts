import { STATUS_CODES } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fetch } from 'undici';
import { KubeConfig } from './config.js';
import { HttpMethod, RequestContext } from './gen/http/http.js';

// Largest delay setTimeout accepts; Node clamps anything larger to 1ms.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Options for {@link Watch}.
 */
export interface WatchOptions {
    /**
     * Inactivity timeout in milliseconds: the watch is aborted with a `TimeoutError`
     * when no data arrives for this long, including while waiting for the initial response.
     *
     * Must be a positive number no larger than 2^31-1; other values make the
     * constructor throw a `RangeError`.
     *
     * Defaults to 90 seconds (`Watch.DEFAULT_REQUEST_TIMEOUT_MS`), which is above
     * the 60 second interval at which the API server sends BOOKMARK events when
     * `allowWatchBookmarks` is set.
     */
    requestTimeoutMs?: number;
}

export class Watch {
    public static SERVER_SIDE_CLOSE: object = { error: 'Connection closed on server' };
    public static readonly DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
    public config: KubeConfig;
    public readonly requestTimeoutMs: number;

    public constructor(config: KubeConfig, options?: WatchOptions) {
        this.config = config;
        const requestTimeoutMs = options?.requestTimeoutMs ?? Watch.DEFAULT_REQUEST_TIMEOUT_MS;
        if (
            typeof requestTimeoutMs !== 'number' ||
            !Number.isFinite(requestTimeoutMs) ||
            requestTimeoutMs <= 0 ||
            requestTimeoutMs > MAX_TIMEOUT_MS
        ) {
            throw new RangeError(
                `requestTimeoutMs must be a positive number no larger than ${MAX_TIMEOUT_MS}, got ${requestTimeoutMs}`,
            );
        }
        this.requestTimeoutMs = requestTimeoutMs;
    }

    /**
     * Watch a resource and deliver parsed events to `callback`. Pass `options.signal` to cancel
     * during authentication, while waiting for response headers, or after the stream opens.
     * Caller cancellation reports the signal's reason to `done` once. Other authentication
     * failures reject the promise. The returned controller can still stop an established watch.
     */
    public async watch(
        path: string,
        queryParams: Record<string, string | number | boolean | undefined>,
        callback: (phase: string, apiObj: any, watchObj?: any) => void,
        done: (err: any) => void,
        options: { signal?: AbortSignal } = {},
    ): Promise<AbortController> {
        const cluster = this.config.getCurrentCluster();
        if (!cluster) {
            throw new Error('No currently active cluster');
        }
        const watchURL = new URL(cluster.server + path);
        watchURL.searchParams.set('watch', 'true');

        for (const [key, val] of Object.entries(queryParams || {})) {
            if (val !== undefined) {
                watchURL.searchParams.set(key, val.toString());
            }
        }

        const controller = new AbortController();
        const callerSignal = options.signal;
        const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;

        let timedOut: boolean = false;
        let timer: NodeJS.Timeout | undefined;
        const clearTimer = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
        };
        const resetTimer = () => {
            clearTimer();
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort(
                    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
                );
            }, this.requestTimeoutMs);
            timer.unref();
        };

        let doneCalled: boolean = false;
        const doneCallOnce = (err: any) => {
            if (!doneCalled) {
                doneCalled = true;
                clearTimer();
                controller.abort();
                if (callerSignal?.aborted) {
                    done(signal.reason);
                } else if (err && timedOut) {
                    done(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
                } else {
                    done(err);
                }
            }
        };

        const ctx = new RequestContext(watchURL.toString(), HttpMethod.GET);
        ctx.setSignal(signal);
        try {
            signal.throwIfAborted();
            await this.config.applySecurityAuthentication(ctx);
            signal.throwIfAborted();
        } catch (err) {
            if (!signal.aborted) {
                throw err;
            }
            doneCallOnce(signal.reason);
            return controller;
        }

        try {
            resetTimer();
            const response = await fetch(watchURL, {
                method: 'GET',
                headers: ctx.getHeaders(),
                dispatcher: ctx.getDispatcher(),
                signal,
            });

            if (response.status === 200) {
                // The connect timeout is over; from here on it becomes an inactivity timeout.
                resetTimer();
                const body = Readable.fromWeb(response.body! as any);

                body.on('error', doneCallOnce);
                body.on('close', () => doneCallOnce(null));
                body.on('finish', () => doneCallOnce(null));

                const lines = createInterface(body);
                lines.on('error', doneCallOnce);
                lines.on('close', () => doneCallOnce(null));
                lines.on('finish', () => doneCallOnce(null));
                lines.on('line', (line) => {
                    try {
                        const data = JSON.parse(line.toString());
                        callback(data.type, data.object, data);
                    } catch {
                        // ignore parse errors
                    }
                });
                body.on('data', resetTimer);
            } else {
                const statusText =
                    response.statusText || STATUS_CODES[response.status] || 'Internal Server Error';
                const error = new Error(statusText) as Error & {
                    statusCode: number | undefined;
                };
                error.statusCode = response.status;
                throw error;
            }
        } catch (err) {
            doneCallOnce(err);
        }

        return controller;
    }
}
