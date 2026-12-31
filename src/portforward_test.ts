import { describe, it } from 'node:test';
import { strictEqual, rejects } from 'node:assert';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import WebSocket from 'isomorphic-ws';
import { ReadableStreamBuffer, WritableStreamBuffer } from 'stream-buffers';
import { anyFunction, anything, capture, instance, mock, verify, when } from 'ts-mockito';

import { KubeConfig } from './config.js';
import { PortForward } from './portforward.js';
import { WebSocketHandler, WebSocketInterface } from './web-socket-handler.js';
import {
    CoreV1Api,
    AppsV1Api,
    V1Service,
    V1Deployment,
    V1LabelSelector,
    V1LabelSelectorRequirement,
    V1Pod,
    V1PodStatus,
} from './gen/index.js';

describe('PortForward', () => {
    it('should correctly port-forward to a url', async () => {
        const kc = new KubeConfig();
        const fakeWebSocket: WebSocketInterface = mock(WebSocketHandler);
        const portForward = new PortForward(kc, true, instance(fakeWebSocket));
        const osStream = new WritableStreamBuffer();
        const errStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        const namespace = 'somenamespace';
        const pod = 'somepod';
        const port = 8080;

        await portForward.portForward(namespace, pod, [port], osStream, errStream, isStream);

        const path = `/api/v1/namespaces/${namespace}/pods/${pod}/portforward?ports=${port}`;
        verify(fakeWebSocket.connect(path, null, anyFunction())).called();
    });

    it('should not disconnect if disconnectOnErr is false', async () => {
        const kc = new KubeConfig();
        const fakeWebSocket: WebSocketInterface = mock(WebSocketHandler);
        const portForward = new PortForward(kc, false, instance(fakeWebSocket));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForward('ns', 'p', [8000], osStream, null, isStream);

        const [, , outputFn] = capture(fakeWebSocket.connect).last();

        strictEqual(typeof outputFn, 'function');
        // this is redundant but needed for the compiler, sigh...
        if (!outputFn) {
            return;
        }
        const buffer = Buffer.alloc(1024, 10);

        // unknown stream shouldn't close the socket.
        outputFn(2, buffer);

        outputFn(0, buffer);
        // first time, drop two bytes for the port number.
        strictEqual(osStream.size(), 1022);
    });

    it('should correctly port-forward streams if err is null', async () => {
        const kc = new KubeConfig();
        const fakeWebSocket: WebSocketInterface = mock(WebSocketHandler);
        const portForward = new PortForward(kc, true, instance(fakeWebSocket));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForward('ns', 'p', [8000], osStream, null, isStream);

        const [, , outputFn] = capture(fakeWebSocket.connect).last();

        strictEqual(typeof outputFn, 'function');
        // this is redundant but needed for the compiler, sigh...
        if (!outputFn) {
            return;
        }
        const buffer = Buffer.alloc(1024, 10);

        // error stream, drop two bytes for the port number.
        outputFn(1, buffer);
        // error stream is null, expect output to be dropped and nothing to change.
        strictEqual(osStream.size(), 0);
    });

    it('should correctly port-forward streams', async () => {
        const kc = new KubeConfig();
        const fakeWebSocket: WebSocketInterface = mock(WebSocketHandler);
        const portForward = new PortForward(kc, true, instance(fakeWebSocket));
        const osStream = new WritableStreamBuffer();
        const errStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForward('ns', 'p', [8000], osStream, errStream, isStream);

        const [, , outputFn] = capture(fakeWebSocket.connect).last();

        strictEqual(typeof outputFn, 'function');
        // this is redundant but needed for the compiler, sigh...
        if (!outputFn) {
            return;
        }
        const buffer = Buffer.alloc(1024, 10);

        outputFn(0, buffer);
        // first time, drop two bytes for the port number.
        strictEqual(osStream.size(), 1022);

        outputFn(0, buffer);
        strictEqual(osStream.size(), 2046);

        // error stream, drop two bytes for the port number.
        outputFn(1, buffer);
        strictEqual(errStream.size(), 1022);

        outputFn(1, buffer);
        strictEqual(errStream.size(), 2046);

        // unknown stream, shouldn't change anything.
        outputFn(2, buffer);
        strictEqual(osStream.size(), 2046);
        strictEqual(errStream.size(), 2046);
    });

    it('should drop the port number from every connection when reconnecting', async () => {
        const kc = new KubeConfig();
        const fakeWebSocket: WebSocketInterface = mock(WebSocketHandler);
        const conn = { readyState: WebSocket.OPEN, send: () => {} };
        when(fakeWebSocket.connect(anything(), null, anyFunction())).thenResolve(
            conn as unknown as WebSocket.WebSocket,
        );
        const portForward = new PortForward(kc, true, instance(fakeWebSocket));
        const osStream = new WritableStreamBuffer();
        const errStream = new WritableStreamBuffer();
        const input = new PassThrough();
        const portNumber = Buffer.from([0x40, 0x1f]); // 8000, little endian

        await portForward.portForward('ns', 'p', [8000], osStream, errStream, input, 3);

        input.write('first');
        await setImmediate();
        const [, , firstOutputFn] = capture(fakeWebSocket.connect).first();
        firstOutputFn!(0, portNumber);
        firstOutputFn!(1, portNumber);
        firstOutputFn!(0, Buffer.from('one'));

        // Writing after the connection is lost opens a second one.
        conn.readyState = WebSocket.CLOSED;
        when(fakeWebSocket.connect(anything(), null, anyFunction())).thenCall(async () => {
            conn.readyState = WebSocket.OPEN;
            return conn;
        });
        input.write('second');
        await setImmediate();
        verify(fakeWebSocket.connect(anything(), null, anyFunction())).twice();
        const [, , secondOutputFn] = capture(fakeWebSocket.connect).last();
        secondOutputFn!(0, portNumber);
        secondOutputFn!(1, portNumber);
        secondOutputFn!(0, Buffer.from('two'));

        strictEqual(osStream.getContentsAsString(), 'onetwo');
        strictEqual(errStream.size(), 0);
    });

    it('should throw with no ports or too many', async () => {
        const kc = new KubeConfig();
        const portForward = new PortForward(kc);
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await rejects(portForward.portForward('ns', 'pod', [], osStream, osStream, isStream), {
            name: 'Error',
            message: 'You must provide at least one port to forward to.',
        });
        await rejects(portForward.portForward('ns', 'pod', [1, 2], osStream, osStream, isStream), {
            name: 'Error',
            message: 'Only one port is currently supported for port-forward',
        });
    });

    it('should port-forward to a service by resolving to the first ready pod', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);
        const mockWebSocket: WebSocketInterface = mock(WebSocketHandler);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: {
                    app: 'test-app',
                    version: 'v1',
                },
            },
        };

        const podMock: V1Pod = {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'test-app-pod-1', namespace: 'default' },
            status: {
                conditions: [
                    {
                        type: 'Ready',
                        status: 'True',
                    } as { type: string; status: string },
                ],
            } as V1PodStatus,
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);
        when(mockCoreApi.listNamespacedPod(anything())).thenResolve({
            items: [podMock],
        });

        const portForward = new PortForward(instance(kc), true, instance(mockWebSocket));
        const osStream = new WritableStreamBuffer();
        const errStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForwardService(
            'default',
            'test-service',
            [8080],
            osStream,
            errStream,
            isStream,
        );

        const path = `/api/v1/namespaces/default/pods/test-app-pod-1/portforward?ports=8080`;
        verify(mockWebSocket.connect(path, null, anyFunction())).called();
    });

    it('should throw error when service has no selector', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: undefined,
            },
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);

        const portForward = new PortForward(instance(kc));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await rejects(
            portForward.portForwardService('default', 'test-service', [8080], osStream, null, isStream),
            {
                name: 'Error',
                message: 'Service default/test-service has no selector defined',
            },
        );
    });

    it('should throw error when no pods match the service selector', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: {
                    app: 'test-app',
                },
            },
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);
        when(mockCoreApi.listNamespacedPod(anything())).thenResolve({
            items: [],
        });

        const portForward = new PortForward(instance(kc));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await rejects(
            portForward.portForwardService('default', 'test-service', [8080], osStream, null, isStream),
            {
                name: 'Error',
                message: 'No pods found with selector "app=test-app" in namespace default',
            },
        );
    });

    it('should throw error when no pods are ready for service selector', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: {
                    app: 'test-app',
                },
            },
        };

        const notReadyPod: V1Pod = {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'test-app-pod-1', namespace: 'default' },
            status: {
                conditions: [
                    {
                        type: 'Ready',
                        status: 'False',
                    } as { type: string; status: string },
                ],
            } as V1PodStatus,
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);
        when(mockCoreApi.listNamespacedPod(anything())).thenResolve({
            items: [notReadyPod],
        });

        const portForward = new PortForward(instance(kc));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await rejects(
            portForward.portForwardService('default', 'test-service', [8080], osStream, null, isStream),
            {
                name: 'Error',
                message: 'No ready pods found with selector "app=test-app" in namespace default',
            },
        );
    });

    describe('portForwardDeployment', () => {
        function setupDeployment(selector?: V1LabelSelector) {
            const kc: KubeConfig = mock(KubeConfig);
            const mockAppsApi: AppsV1Api = mock(AppsV1Api);
            const mockCoreApi: CoreV1Api = mock(CoreV1Api);
            const mockWebSocket: WebSocketInterface = mock(WebSocketHandler);

            when(kc.makeApiClient(AppsV1Api)).thenReturn(instance(mockAppsApi));
            when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

            const deploymentMock: V1Deployment = {
                apiVersion: 'apps/v1',
                kind: 'Deployment',
                metadata: { name: 'test-deployment', namespace: 'default' },
                spec: {
                    ...(selector === undefined ? {} : { selector }),
                    template: {
                        metadata: { labels: { app: 'test-app', env: 'prod' } },
                        spec: { containers: [] },
                    },
                } as V1Deployment['spec'],
            };
            when(mockAppsApi.readNamespacedDeployment(anything())).thenResolve(deploymentMock);

            const portForward = new PortForward(instance(kc), true, instance(mockWebSocket));
            return { portForward, mockCoreApi, mockWebSocket };
        }

        const selectorCases: { name: string; selector: V1LabelSelector; expectedSelector: string }[] = [
            {
                name: 'matchLabels only',
                selector: { matchLabels: { app: 'test-app', env: 'prod' } },
                expectedSelector: 'app=test-app,env=prod',
            },
            {
                name: 'In',
                selector: { matchExpressions: [{ key: 'env', operator: 'In', values: ['prod', 'staging'] }] },
                expectedSelector: 'env in (prod,staging)',
            },
            {
                name: 'NotIn',
                selector: {
                    matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['frontend', 'backend'] }],
                },
                expectedSelector: 'tier notin (frontend,backend)',
            },
            {
                name: 'Exists',
                selector: { matchExpressions: [{ key: 'debug', operator: 'Exists' }] },
                expectedSelector: 'debug',
            },
            {
                name: 'DoesNotExist',
                selector: { matchExpressions: [{ key: 'deprecated', operator: 'DoesNotExist', values: [] }] },
                expectedSelector: '!deprecated',
            },
            {
                name: 'matchLabels and matchExpressions',
                selector: {
                    matchLabels: { app: 'test-app', env: 'prod' },
                    matchExpressions: [
                        { key: 'tier', operator: 'In', values: ['api', 'worker'] },
                        { key: 'debug', operator: 'DoesNotExist' },
                    ],
                },
                expectedSelector: 'app=test-app,env=prod,tier in (api,worker),!debug',
            },
            {
                name: 'matchExpressions with empty matchLabels',
                selector: {
                    matchLabels: {},
                    matchExpressions: [
                        { key: 'env', operator: 'NotIn', values: ['dev'] },
                        { key: 'enabled', operator: 'Exists' },
                    ],
                },
                expectedSelector: 'env notin (dev),enabled',
            },
        ];

        for (const { name, selector, expectedSelector } of selectorCases) {
            it(`should port-forward to a ready pod using ${name}`, async () => {
                const { portForward, mockCoreApi, mockWebSocket } = setupDeployment(selector);
                const podMock: V1Pod = {
                    apiVersion: 'v1',
                    kind: 'Pod',
                    metadata: { name: 'test-app-deploy-1', namespace: 'default' },
                    status: { conditions: [{ type: 'Ready', status: 'True' }] },
                };
                when(mockCoreApi.listNamespacedPod(anything())).thenResolve({ items: [podMock] });

                await portForward.portForwardDeployment(
                    'default',
                    'test-deployment',
                    [8080],
                    new WritableStreamBuffer(),
                    new WritableStreamBuffer(),
                    new ReadableStreamBuffer(),
                );

                const [request] = capture(mockCoreApi.listNamespacedPod).last();
                strictEqual(request.namespace, 'default');
                strictEqual(request.labelSelector, expectedSelector);

                const path = '/api/v1/namespaces/default/pods/test-app-deploy-1/portforward?ports=8080';
                verify(mockWebSocket.connect(path, null, anyFunction())).called();
            });
        }

        const missingSelectors: { name: string; selector?: V1LabelSelector }[] = [
            { name: 'missing selector' },
            { name: 'empty selector', selector: {} },
            { name: 'undefined matchLabels', selector: { matchLabels: undefined } },
            { name: 'empty matchLabels', selector: { matchLabels: {} } },
            { name: 'empty matchExpressions', selector: { matchExpressions: [] } },
            {
                name: 'empty matchLabels and matchExpressions',
                selector: { matchLabels: {}, matchExpressions: [] },
            },
        ];
        const invalidExpressions = [
            {
                name: 'In with omitted values',
                expression: { operator: 'In' },
                message: 'Operator In requires non-empty values',
            },
            {
                name: 'In with empty values',
                expression: { operator: 'In', values: [] },
                message: 'Operator In requires non-empty values',
            },
            {
                name: 'NotIn with omitted values',
                expression: { operator: 'NotIn' },
                message: 'Operator NotIn requires non-empty values',
            },
            {
                name: 'NotIn with empty values',
                expression: { operator: 'NotIn', values: [] },
                message: 'Operator NotIn requires non-empty values',
            },
            {
                name: 'Exists with values',
                expression: { operator: 'Exists', values: ['prod'] },
                message: 'Operator Exists does not accept values',
            },
            {
                name: 'DoesNotExist with values',
                expression: { operator: 'DoesNotExist', values: ['prod'] },
                message: 'Operator DoesNotExist does not accept values',
            },
            {
                name: 'unsupported operator Gt',
                expression: { operator: 'Gt', values: ['1'] },
                message: 'Unsupported label selector operator: Gt',
            },
        ];
        const invalidExpressionKeys = [
            {
                name: 'a missing expression key',
                expression: { operator: 'Exists' } as V1LabelSelectorRequirement,
            },
            { name: 'an empty expression key', expression: { key: '', operator: 'Exists' } },
            { name: 'a whitespace-only expression key', expression: { key: ' \t\n', operator: 'Exists' } },
        ];
        const rejectionCases = [
            ...missingSelectors.map(({ name, selector }) => ({
                name,
                selector,
                message: 'Deployment default/test-deployment has no selector defined',
            })),
            ...invalidExpressions.map(({ name, expression, message }) => ({
                name,
                selector: {
                    matchLabels: { app: 'test-app' },
                    matchExpressions: [{ key: 'env', ...expression }],
                },
                message,
            })),
            ...[undefined, { app: 'test-app' }].flatMap((matchLabels) =>
                invalidExpressionKeys.map(({ name, expression }) => ({
                    name: matchLabels ? `${name} with valid matchLabels` : name,
                    selector: { matchLabels, matchExpressions: [expression] },
                    message: 'Label selector expression requires a non-empty key',
                })),
            ),
        ];

        for (const { name, selector, message } of rejectionCases) {
            it(`should reject ${name} before listing pods or connecting`, async () => {
                const { portForward, mockCoreApi, mockWebSocket } = setupDeployment(selector);

                await rejects(
                    portForward.portForwardDeployment(
                        'default',
                        'test-deployment',
                        [8080],
                        new WritableStreamBuffer(),
                        null,
                        new ReadableStreamBuffer(),
                    ),
                    { name: 'Error', message },
                );

                verify(mockCoreApi.listNamespacedPod(anything())).never();
                verify(mockWebSocket.connect(anything(), anything(), anything())).never();
            });
        }
    });

    it('should support full kubernetes label selector syntax for services', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);
        const mockWebSocket: WebSocketInterface = mock(WebSocketHandler);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: {
                    'app.kubernetes.io/name': 'myapp',
                    'app.kubernetes.io/version': '1.0',
                },
            },
        };

        const podMock: V1Pod = {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'myapp-pod-1', namespace: 'default' },
            status: {
                conditions: [
                    {
                        type: 'Ready',
                        status: 'True',
                    } as { type: string; status: string },
                ],
            } as V1PodStatus,
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);
        when(mockCoreApi.listNamespacedPod(anything())).thenResolve({
            items: [podMock],
        });

        const portForward = new PortForward(instance(kc), true, instance(mockWebSocket));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForwardService('default', 'test-service', [8080], osStream, null, isStream);

        const path = `/api/v1/namespaces/default/pods/myapp-pod-1/portforward?ports=8080`;
        verify(mockWebSocket.connect(path, null, anyFunction())).called();
    });

    it('should use the first ready pod when multiple pods match the selector', async () => {
        const kc: KubeConfig = mock(KubeConfig);
        const mockCoreApi: CoreV1Api = mock(CoreV1Api);
        const mockWebSocket: WebSocketInterface = mock(WebSocketHandler);

        when(kc.makeApiClient(CoreV1Api)).thenReturn(instance(mockCoreApi));

        const serviceMock: V1Service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: 'test-service', namespace: 'default' },
            spec: {
                selector: {
                    app: 'test-app',
                },
            },
        };

        const pod1: V1Pod = {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'test-app-pod-1', namespace: 'default' },
            status: {
                conditions: [
                    {
                        type: 'Ready',
                        status: 'True',
                    } as { type: string; status: string },
                ],
            } as V1PodStatus,
        };

        const pod2: V1Pod = {
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: { name: 'test-app-pod-2', namespace: 'default' },
            status: {
                conditions: [
                    {
                        type: 'Ready',
                        status: 'True',
                    } as { type: string; status: string },
                ],
            } as V1PodStatus,
        };

        when(mockCoreApi.readNamespacedService(anything())).thenResolve(serviceMock);
        when(mockCoreApi.listNamespacedPod(anything())).thenResolve({
            items: [pod1, pod2],
        });

        const portForward = new PortForward(instance(kc), true, instance(mockWebSocket));
        const osStream = new WritableStreamBuffer();
        const isStream = new ReadableStreamBuffer();

        await portForward.portForwardService('default', 'test-service', [8080], osStream, null, isStream);

        // Should use the first pod (pod1)
        const path = `/api/v1/namespaces/default/pods/test-app-pod-1/portforward?ports=8080`;
        verify(mockWebSocket.connect(path, null, anyFunction())).called();
    });
});
