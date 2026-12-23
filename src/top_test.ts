import { afterEach, beforeEach, describe, it } from 'node:test';
import { deepEqual, deepStrictEqual, strictEqual } from 'assert';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { KubeConfig } from './config.js';
import { Metrics, PodMetricsList } from './metrics.js';
import { CurrentResourceUsage, ResourceUsage, topNodes, topPods } from './top.js';
import { CoreV1Api, V1Node, V1Pod } from './api.js';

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
            containers: [{ name: 'nginx', usage: { cpu: '50000000n', memory: '3912Ki' } }],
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
                { name: 'nginx', usage: { cpu: '0', memory: '4012Ki' } },
                { name: 'sidecar', usage: { cpu: '1400000000n', memory: '3012Ki' } },
            ],
        },
    ],
};

const bestEffortPodList: V1Pod[] = [
    {
        metadata: {
            name: 'dice-roller-7c76898b4d-shm9p',
            namespace: 'default',
        },
        spec: {
            containers: [
                {
                    name: 'nginx',
                },
            ],
        },
    },
];

const podList: V1Pod[] = [
    {
        metadata: {
            name: 'dice-roller-7c76898b4d-shm9p',
            namespace: 'default',
        },
        spec: {
            containers: [
                {
                    name: 'nginx',
                    resources: {
                        requests: {
                            memory: '100Mi',
                            cpu: '100m',
                        },
                        limits: {
                            memory: '100Mi',
                            cpu: '100m',
                        },
                    },
                },
            ],
            nodeName: 'node1',
        },
        status: {
            phase: 'Running',
        },
    },
    {
        metadata: {
            name: 'other-pod-7c76898b4e-12kj',
            namespace: 'default',
        },
        spec: {
            containers: [
                {
                    name: 'nginx',
                    resources: {
                        requests: {
                            memory: '100Mi',
                            cpu: '100m',
                        },
                        limits: {
                            memory: '100Mi',
                            cpu: '100m',
                        },
                    },
                },
                {
                    name: 'sidecar',
                    resources: {
                        requests: {
                            memory: '50Mi',
                            cpu: '2',
                        },
                        limits: {
                            memory: '100Mi',
                            cpu: '2',
                        },
                    },
                },
            ],
            nodeName: 'node1',
        },
        status: {
            phase: 'Running',
        },
    },
];

const nodeList: V1Node[] = [
    {
        metadata: {
            name: 'node1',
        },
        status: {
            capacity: {
                cpu: '4',
                memory: '16Gi',
            },
            allocatable: {
                cpu: '4',
                memory: '16Gi',
            },
        },
    },
    {
        metadata: {
            name: 'node2',
        },
        status: {
            capacity: {
                cpu: '8',
                memory: '32Gi',
            },
            allocatable: {
                cpu: '8',
                memory: '32Gi',
            },
        },
    },
];

const TEST_NAMESPACE = 'test-namespace';

const testConfigOptions: any = {
    clusters: [{ name: 'cluster', server: 'https://127.0.0.1:51010' }],
    users: [{ name: 'user', password: 'password' }],
    contexts: [{ name: 'currentContext', cluster: 'cluster', user: 'user' }],
    currentContext: 'currentContext',
};

describe('Top', () => {
    describe('topPods', () => {
        let mockAgent: MockAgent;
        let originalDispatcher: Dispatcher;
        let topPodsFunc: () => ReturnType<typeof topPods>;

        beforeEach(() => {
            originalDispatcher = getGlobalDispatcher();
            mockAgent = new MockAgent();
            setGlobalDispatcher(mockAgent);
            mockAgent.disableNetConnect();

            const kc = new KubeConfig();
            kc.loadFromOptions(testConfigOptions);
            const metricsClient = new Metrics(kc);
            const core = kc.makeApiClient(CoreV1Api);
            topPodsFunc = () => topPods(core, metricsClient);
        });

        afterEach(async () => {
            await mockAgent.close();
            setGlobalDispatcher(originalDispatcher);
        });

        it('should return empty when no pods', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [] }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            deepStrictEqual(result, []);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return use cluster scope when namespace empty string', async () => {
            const kc = new KubeConfig();
            kc.loadFromOptions(testConfigOptions);
            const metricsClient = new Metrics(kc);
            const core = kc.makeApiClient(CoreV1Api);
            const topPodsFuncEmpty = () => topPods(core, metricsClient, '');
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [] }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFuncEmpty();
            deepStrictEqual(result, []);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return cluster wide pod metrics', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(mockedPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: podList }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            strictEqual(result.length, 2);
            deepStrictEqual(result[0].CPU, new CurrentResourceUsage(0.05, 0.1, 0.1));
            deepStrictEqual(
                result[0].Memory,
                new CurrentResourceUsage(BigInt('4005888'), BigInt('104857600'), BigInt('104857600')),
            );
            deepEqual(result[0].Containers, [
                {
                    CPUUsage: {
                        CurrentUsage: 0.05,
                        LimitTotal: 0.1,
                        RequestTotal: 0.1,
                    },
                    Container: 'nginx',
                    MemoryUsage: {
                        CurrentUsage: BigInt('4005888'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('104857600'),
                    },
                },
            ]);
            deepStrictEqual(result[1].CPU, new CurrentResourceUsage(1.4, 2.1, 2.1));
            deepStrictEqual(
                result[1].Memory,
                new CurrentResourceUsage(BigInt('7192576'), BigInt('157286400'), BigInt('209715200')),
            );
            deepEqual(result[1].Containers, [
                {
                    CPUUsage: {
                        CurrentUsage: 0,
                        LimitTotal: 0.1,
                        RequestTotal: 0.1,
                    },
                    Container: 'nginx',
                    MemoryUsage: {
                        CurrentUsage: BigInt('4108288'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('104857600'),
                    },
                },
                {
                    CPUUsage: {
                        CurrentUsage: 1.4,
                        LimitTotal: 2,
                        RequestTotal: 2,
                    },
                    Container: 'sidecar',
                    MemoryUsage: {
                        CurrentUsage: BigInt('3084288'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('52428800'),
                    },
                },
            ]);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return best effort pod metrics', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(mockedPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: bestEffortPodList }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            strictEqual(result.length, 1);
            deepStrictEqual(result[0].CPU, new CurrentResourceUsage(0.05, 0, 0));
            deepStrictEqual(result[0].Memory, new CurrentResourceUsage(BigInt('4005888'), 0, 0));
            deepEqual(result[0].Containers, [
                {
                    CPUUsage: {
                        CurrentUsage: 0.05,
                        LimitTotal: 0,
                        RequestTotal: 0,
                    },
                    Container: 'nginx',
                    MemoryUsage: {
                        CurrentUsage: BigInt('4005888'),
                        LimitTotal: 0,
                        RequestTotal: 0,
                    },
                },
            ]);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return 0 when pod metrics missing', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: podList }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            strictEqual(result.length, 2);
            deepStrictEqual(result[0].CPU, new CurrentResourceUsage(0, 0.1, 0.1));
            deepStrictEqual(
                result[0].Memory,
                new CurrentResourceUsage(0, BigInt('104857600'), BigInt('104857600')),
            );
            deepStrictEqual(result[0].Containers, []);
            deepStrictEqual(result[1].CPU, new CurrentResourceUsage(0, 2.1, 2.1));
            deepStrictEqual(
                result[1].Memory,
                new CurrentResourceUsage(0, BigInt('157286400'), BigInt('209715200')),
            );
            deepStrictEqual(result[1].Containers, []);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should match pod metrics by namespace as well as name', async () => {
            const podMetric = (namespace: string, cpu: string) => ({
                metadata: {
                    name: 'web',
                    namespace,
                    selfLink: `/apis/metrics.k8s.io/v1beta1/namespaces/${namespace}/pods/web`,
                    creationTimestamp: '2021-09-26T11:57:27Z',
                },
                timestamp: '2021-09-26T11:57:21Z',
                window: '30s',
                containers: [{ name: 'nginx', usage: { cpu, memory: '1Ki' } }],
            });
            const pod = (namespace: string): V1Pod => ({
                metadata: { name: 'web', namespace },
                spec: { containers: [{ name: 'nginx' }] },
            });
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({
                    ...emptyPodMetrics,
                    items: [podMetric('team-a', '100m'), podMetric('team-b', '300m')],
                }),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [pod('team-a'), pod('team-b')] }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            strictEqual(result.length, 2);
            strictEqual(result[0].Pod.metadata!.namespace, 'team-a');
            strictEqual(result[0].CPU.CurrentUsage, 0.1);
            strictEqual(result[1].Pod.metadata!.namespace, 'team-b');
            strictEqual(result[1].CPU.CurrentUsage, 0.3);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should sum pod memory requests independently from limits', async () => {
            const pod: V1Pod = {
                metadata: {
                    name: 'pod-with-distinct-memory-requests-and-limits',
                },
                spec: {
                    containers: [
                        {
                            name: 'first',
                            resources: {
                                requests: { memory: '100Mi' },
                                limits: { memory: '200Mi' },
                            },
                        },
                        {
                            name: 'second',
                            resources: {
                                requests: { memory: '50Mi' },
                                limits: { memory: '300Mi' },
                            },
                        },
                    ],
                },
            };
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(emptyPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [pod] }),
                { headers: { 'content-type': 'application/json' } },
            );

            const result = await topPodsFunc();

            deepStrictEqual(
                result[0].Memory,
                new CurrentResourceUsage(0, BigInt('157286400'), BigInt('524288000')),
            );
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return empty array when pods missing', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/apis/metrics.k8s.io/v1beta1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify(mockedPodMetrics),
                { headers: { 'content-type': 'application/json' } },
            );
            pool.intercept({ path: '/api/v1/pods', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [] }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFunc();
            strictEqual(result.length, 0);
            mockAgent.assertNoPendingInterceptors();
        });
        it('should return namespace pod metrics', async () => {
            const kc = new KubeConfig();
            kc.loadFromOptions(testConfigOptions);
            const metricsClient = new Metrics(kc);
            const core = kc.makeApiClient(CoreV1Api);
            const topPodsFuncNamespace = () => topPods(core, metricsClient, TEST_NAMESPACE);
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({
                path: `/apis/metrics.k8s.io/v1beta1/namespaces/${TEST_NAMESPACE}/pods`,
                method: 'GET',
            }).reply(200, JSON.stringify(mockedPodMetrics), {
                headers: { 'content-type': 'application/json' },
            });
            pool.intercept({ path: `/api/v1/namespaces/${TEST_NAMESPACE}/pods`, method: 'GET' }).reply(
                200,
                JSON.stringify({ items: podList }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topPodsFuncNamespace();
            strictEqual(result.length, 2);
            deepStrictEqual(result[0].CPU, new CurrentResourceUsage(0.05, 0.1, 0.1));
            deepStrictEqual(
                result[0].Memory,
                new CurrentResourceUsage(BigInt('4005888'), BigInt('104857600'), BigInt('104857600')),
            );
            deepEqual(result[0].Containers, [
                {
                    CPUUsage: {
                        CurrentUsage: 0.05,
                        LimitTotal: 0.1,
                        RequestTotal: 0.1,
                    },
                    Container: 'nginx',
                    MemoryUsage: {
                        CurrentUsage: BigInt('4005888'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('104857600'),
                    },
                },
            ]);
            deepStrictEqual(result[1].CPU, new CurrentResourceUsage(1.4, 2.1, 2.1));
            deepStrictEqual(
                result[1].Memory,
                new CurrentResourceUsage(BigInt('7192576'), BigInt('157286400'), BigInt('209715200')),
            );
            deepEqual(result[1].Containers, [
                {
                    CPUUsage: {
                        CurrentUsage: 0,
                        LimitTotal: 0.1,
                        RequestTotal: 0.1,
                    },
                    Container: 'nginx',
                    MemoryUsage: {
                        CurrentUsage: BigInt('4108288'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('104857600'),
                    },
                },
                {
                    CPUUsage: {
                        CurrentUsage: 1.4,
                        LimitTotal: 2,
                        RequestTotal: 2,
                    },
                    Container: 'sidecar',
                    MemoryUsage: {
                        CurrentUsage: BigInt('3084288'),
                        LimitTotal: BigInt('104857600'),
                        RequestTotal: BigInt('52428800'),
                    },
                },
            ]);
            mockAgent.assertNoPendingInterceptors();
        });
    });
    describe('topNodes', () => {
        let mockAgent: MockAgent;
        let originalDispatcher: Dispatcher;
        let topNodesFunc: () => ReturnType<typeof topNodes>;

        beforeEach(() => {
            originalDispatcher = getGlobalDispatcher();
            mockAgent = new MockAgent();
            setGlobalDispatcher(mockAgent);
            mockAgent.disableNetConnect();

            const kc = new KubeConfig();
            kc.loadFromOptions(testConfigOptions);
            const core = kc.makeApiClient(CoreV1Api);
            topNodesFunc = () => topNodes(core);
        });

        afterEach(async () => {
            await mockAgent.close();
            setGlobalDispatcher(originalDispatcher);
        });

        it('should return empty when no nodes', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/api/v1/nodes', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: [] }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topNodesFunc();
            deepStrictEqual(result, []);
            mockAgent.assertNoPendingInterceptors();
        });

        it('should return cluster wide node metrics', async () => {
            const pool = mockAgent.get(testConfigOptions.clusters[0].server);
            pool.intercept({ path: '/api/v1/pods', method: 'GET' })
                .reply(200, JSON.stringify({ items: podList }), {
                    headers: { 'content-type': 'application/json' },
                })
                .times(2);
            pool.intercept({ path: '/api/v1/nodes', method: 'GET' }).reply(
                200,
                JSON.stringify({ items: nodeList }),
                { headers: { 'content-type': 'application/json' } },
            );
            const result = await topNodesFunc();
            strictEqual(result.length, 2);
            deepStrictEqual(result[0].CPU, new ResourceUsage(4, 2.2, 2.2));
            deepStrictEqual(
                result[0].Memory,
                new ResourceUsage(BigInt('17179869184'), BigInt('262144000'), BigInt('314572800')),
            );
            deepStrictEqual(result[1].CPU, new ResourceUsage(8, 0, 0));
            deepStrictEqual(result[1].Memory, new ResourceUsage(BigInt('34359738368'), 0, 0));
            mockAgent.assertNoPendingInterceptors();
        });
    });
});
