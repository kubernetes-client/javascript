import { beforeEach, afterEach, describe, it } from 'node:test';
import { deepStrictEqual, ok, match, rejects, strictEqual } from 'node:assert';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { KubeConfig } from './config.js';
import { V1Status, ApiException } from './gen/index.js';
import { Metrics, NodeMetricsList, PodMetricsList } from './metrics.js';

const emptyPodMetrics: PodMetricsList = {
    kind: 'PodMetricsList',
    apiVersion: 'metrics.k8s.io/v1beta1',
    metadata: {
        selfLink: '/apis/metrics.k8s.io/v1beta1/pods',
    },
    items: [],
};

const mockedPodMetrics: PodMetricsList = {
    kind: 'PodMetricsList',
    apiVersion: 'metrics.k8s.io/v1beta1',
    metadata: { selfLink: '/apis/metrics.k8s.io/v1beta1/pods/' },
    items: [
        {
            metadata: {
                name: 'dice-roller-7c76898b4d-shm9p',
                namespace: 'default',
                selfLink: '/apis/metrics.k8s.io/v1beta1/namespaces/default/pods/dice-roller-7c76898b4d-shm9p',
                creationTimestamp: '2021-09-26T11:57:27Z',
            },
            timestamp: '2021-09-26T11:57:21Z',
            window: '30s',
            containers: [{ name: 'nginx', usage: { cpu: '10', memory: '3912Ki' } }],
        },
        {
            metadata: {
                name: 'other-pod-7c76898b4e-12kj',
                namespace: 'default',
                selfLink: '/apis/metrics.k8s.io/v1beta1/namespaces/default/pods/other-pod-7c76898b4e-12kj',
                creationTimestamp: '2021-09-26T11:57:27Z',
            },
            timestamp: '2021-09-26T11:57:21Z',
            window: '30s',
            containers: [
                { name: 'nginx', usage: { cpu: '15', memory: '4012Ki' } },
                { name: 'sidecar', usage: { cpu: '16', memory: '3012Ki' } },
            ],
        },
    ],
};

const emptyNodeMetrics: NodeMetricsList = {
    kind: 'NodeMetricsList',
    apiVersion: 'metrics.k8s.io/v1beta1',
    metadata: { selfLink: '/apis/metrics.k8s.io/v1beta1/nodes/' },
    items: [],
};

const mockedNodeMetrics: NodeMetricsList = {
    kind: 'NodeMetricsList',
    apiVersion: 'metrics.k8s.io/v1beta1',
    metadata: { selfLink: '/apis/metrics.k8s.io/v1beta1/nodes/' },
    items: [
        {
            metadata: {
                name: 'a-node',
                selfLink: '/apis/metrics.k8s.io/v1beta1/nodes/a-node',
                creationTimestamp: '2021-09-26T16:01:53Z',
            },
            timestamp: '2021-09-26T16:01:11Z',
            window: '30s',
            usage: { cpu: '214650124n', memory: '801480Ki' },
        },
    ],
};

const TEST_NAMESPACE = 'test-namespace';

const testConfigOptions: any = {
    clusters: [{ name: 'cluster', server: 'https://127.0.0.1:51010' }],
    users: [{ name: 'user', password: 'password' }],
    contexts: [{ name: 'currentContext', cluster: 'cluster', user: 'user' }],
    currentContext: 'currentContext',
};

const systemUnderTest = (options: any = testConfigOptions, mockAgent: MockAgent): Metrics => {
    const kc = new KubeConfig();
    kc.loadFromOptions(options);
    const metricsClient = new Metrics(kc);

    return metricsClient;
};

describe('Metrics', () => {
    const realDispatcher = getGlobalDispatcher();
    describe('getPodMetrics', () => {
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

        it('should return cluster scope empty pods list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            const response = await metricsClient.getPodMetrics();
            deepStrictEqual(response, emptyPodMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return cluster scope empty pods list when namespace is empty string', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            const response = await metricsClient.getPodMetrics('');
            deepStrictEqual(response, emptyPodMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return namespace scope empty pods list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({
                path: `/apis/metrics.k8s.io/v1beta1/namespaces/${TEST_NAMESPACE}/pods`,
                method: 'GET',
            }).reply(200, JSON.stringify(emptyPodMetrics), {
                headers: { 'content-type': 'application/json' },
            });
            const response = await metricsClient.getPodMetrics(TEST_NAMESPACE);
            deepStrictEqual(response, emptyPodMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return cluster scope pods metrics list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(mockedPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            const response = await metricsClient.getPodMetrics();
            deepStrictEqual(response, mockedPodMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return namespace scope pods metric list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({
                path: `/apis/metrics.k8s.io/v1beta1/namespaces/${TEST_NAMESPACE}/pods`,
                method: 'GET',
            }).reply(200, JSON.stringify(mockedPodMetrics), {
                headers: { 'content-type': 'application/json' },
            });
            const response = await metricsClient.getPodMetrics(TEST_NAMESPACE);
            deepStrictEqual(response, mockedPodMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should when connection refused', async () => {
            const originalMockDispatcher = getGlobalDispatcher();
            try {
                setGlobalDispatcher(realDispatcher);
                const kc = new KubeConfig();
                kc.loadFromOptions({
                    clusters: [{ name: 'cluster', server: 'https://127.0.0.1:51011' }],
                    users: [{ name: 'user', password: 'password' }],
                    contexts: [{ name: 'currentContext', cluster: 'cluster', user: 'user' }],
                    currentContext: 'currentContext',
                });
                const metricsClient = new Metrics(kc);
                await rejects(metricsClient.getPodMetrics(), (err) => {
                    ok(err instanceof ApiException);
                    match(err.message, /connect ECONNREFUSED 127.0.0.1:51011/);
                    return true;
                });
            } finally {
                setGlobalDispatcher(originalMockDispatcher);
            }
        });
        it('should throw when no current cluster', async () => {
            const metricsClient = systemUnderTest(
                {
                    clusters: [{ name: 'cluster', server: 'https://127.0.0.1:51010' }],
                    users: [{ name: 'user', password: 'password' }],
                    contexts: [{ name: 'currentContext', cluster: 'cluster', user: 'user' }],
                },
                mockAgent,
            );
            await rejects(metricsClient.getPodMetrics(), {
                name: 'Error',
                message: 'No currently active cluster',
            });
            mockAgent.assertNoPendingInterceptors();
        });
        it('should resolve to error when 500 - V1 Status', async () => {
            const response: V1Status = {
                code: 12345,
                message: 'some message',
            };
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                500,
                JSON.stringify(response),
                { headers: { 'content-type': 'application/json' } },
            );
            await rejects(metricsClient.getPodMetrics(), (e) => {
                ok(e instanceof ApiException);
                strictEqual(e.code, response.code);
                strictEqual(e.body.message, response.message);
                return true;
            });
            mockAgent.assertNoPendingInterceptors();
        });
        it('should resolve to error when 500 - non-V1Status', async () => {
            const response = 'some other response';
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                500,
                JSON.stringify(response),
                { headers: { 'content-type': 'application/json' } },
            );
            await rejects(metricsClient.getPodMetrics(), (e) => {
                ok(e instanceof ApiException);
                strictEqual(e.code, 500);
                match(e.message, /Error occurred in metrics request/);
                return true;
            });
            mockAgent.assertNoPendingInterceptors();
        });
        it('should pass the V1Status through for any error status', async () => {
            const response: V1Status = {
                kind: 'Status',
                apiVersion: 'v1',
                metadata: {},
                status: 'Failure',
                message: 'the server could not find the requested resource',
                reason: 'NotFound',
                code: 404,
            };
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                404,
                JSON.stringify(response),
                { headers: { 'content-type': 'application/json' } },
            );
            await rejects(metricsClient.getPodMetrics(), {
                code: 404,
                body: response,
                message: /the server could not find the requested resource/,
            });
            mockAgent.assertNoPendingInterceptors();
        });
        it('should use the HTTP status when the V1Status has no code', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                403,
                JSON.stringify({ message: 'pods.metrics.k8s.io is forbidden' }),
                { headers: { 'content-type': 'application/json' } },
            );
            await rejects(metricsClient.getPodMetrics(), {
                code: 403,
                message: /pods.metrics.k8s.io is forbidden/,
            });
            mockAgent.assertNoPendingInterceptors();
        });
        for (const [status, body] of [
            [404, '404 page not found'],
            [500, '<html>bad gateway</html>'],
            [503, ''],
            [400, 'null'],
        ] as const) {
            it(`should keep status ${status} when the body ${JSON.stringify(body)} is not a V1Status`, async () => {
                const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
                const pool = mockAgent.get(testConfigOptions.clusters[0].server);
                pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                    status,
                    body,
                );
                await rejects(metricsClient.getPodMetrics(), (e) => {
                    ok(e instanceof ApiException);
                    strictEqual(e.code, status);
                    strictEqual(e.body, undefined);
                    match(e.message, /Error occurred in metrics request/);
                    return true;
                });
                mockAgent.assertNoPendingInterceptors();
            });
        }
        it('should keep the original error as cause when the request fails', async () => {
            const networkError = new Error('connect ECONNREFUSED');
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).replyWithError(
                networkError,
            );
            await rejects(metricsClient.getPodMetrics(), (e: any) => {
                ok(e instanceof ApiException);
                strictEqual(e.code, 500);
                match(e.message, /connect ECONNREFUSED/);
                ok(e.cause instanceof TypeError);
                strictEqual(e.cause.cause, networkError);
                return true;
            });
            mockAgent.assertNoPendingInterceptors();
        });
    });
    describe('getNodeMetrics', () => {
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

        it('should return empty nodes list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/nodes', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyNodeMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            const response = await metricsClient.getNodeMetrics();
            deepStrictEqual(response, emptyNodeMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return nodes metrics list', async () => {
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/nodes', method: 'GET' }).reply(
                200,
                JSON.stringify(mockedNodeMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            const response = await metricsClient.getNodeMetrics();
            deepStrictEqual(response, mockedNodeMetrics);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should resolve to error when 500', async () => {
            const response: V1Status = {
                code: 12345,
                message: 'some message',
            };
            const metricsClient = systemUnderTest(testConfigOptions, mockAgent);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/nodes', method: 'GET' }).reply(
                500,
                JSON.stringify(response),
                { headers: { 'content-type': 'application/json' } },
            );
            await rejects(metricsClient.getNodeMetrics(), (e) => {
                ok(e instanceof ApiException);
                strictEqual(e.code, response.code);
                strictEqual(e.body.message, response.message);
                return true;
            });
            mockAgent.assertNoPendingInterceptors();
        });
    });
});
