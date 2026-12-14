import { fetch } from 'undici';
import { HttpMethod, RequestContext } from './gen/index.js';
import { KubeConfig } from './config.js';
import { ApiException, V1Status } from './gen/index.js';
import { normalizeResponseHeaders, readStatus } from './util.js';

export interface Usage {
    cpu: string;
    memory: string;
}

export interface ContainerMetric {
    name: string;
    usage: Usage;
}

export interface PodMetric {
    metadata: {
        name: string;
        namespace: string;
        selfLink: string;
        creationTimestamp: string;
        labels?: { [key: string]: string };
    };
    timestamp: string;
    window: string;
    containers: ContainerMetric[];
}

export interface NodeMetric {
    metadata: {
        name: string;
        selfLink: string;
        creationTimestamp: string;
        labels?: { [key: string]: string };
    };
    timestamp: string;
    window: string;
    usage: Usage;
}

export interface PodMetricsList {
    kind: 'PodMetricsList';
    apiVersion: 'metrics.k8s.io/v1beta1';
    metadata: {
        selfLink: string;
    };
    items: PodMetric[];
}

export interface NodeMetricsList {
    kind: 'NodeMetricsList';
    apiVersion: 'metrics.k8s.io/v1beta1';
    metadata: {
        selfLink: string;
    };
    items: NodeMetric[];
}

export class Metrics {
    private config: KubeConfig;

    public constructor(config: KubeConfig) {
        this.config = config;
    }

    public async getNodeMetrics(): Promise<NodeMetricsList> {
        return this.metricsApiRequest<NodeMetricsList>('/apis/metrics.k8s.io/v1beta1/nodes');
    }

    public async getPodMetrics(namespace?: string): Promise<PodMetricsList> {
        let path: string;

        if (namespace !== undefined && namespace.length > 0) {
            path = `/apis/metrics.k8s.io/v1beta1/namespaces/${namespace}/pods`;
        } else {
            path = '/apis/metrics.k8s.io/v1beta1/pods';
        }

        return this.metricsApiRequest<PodMetricsList>(path);
    }

    private async metricsApiRequest<T extends PodMetricsList | NodeMetricsList>(path: string): Promise<T> {
        const cluster = this.config.getCurrentCluster();
        if (!cluster) {
            throw new Error('No currently active cluster');
        }

        const requestURL = cluster.server + path;

        const ctx = new RequestContext(requestURL, HttpMethod.GET);
        await this.config.applySecurityAuthentication(ctx);

        try {
            const response = await fetch(requestURL, {
                method: 'GET',
                headers: ctx.getHeaders(),
                dispatcher: ctx.getDispatcher(),
            });
            const { status } = response;

            if (status === 200) {
                return (await response.json()) as T;
            }

            const v1status = await readStatus(response);
            if (v1status) {
                throw new ApiException<V1Status>(
                    v1status.code ?? status,
                    v1status.message,
                    v1status,
                    normalizeResponseHeaders(response),
                );
            }

            throw new ApiException<undefined>(
                status,
                'Error occurred in metrics request',
                undefined,
                normalizeResponseHeaders(response),
            );
        } catch (e: any) {
            if (e instanceof ApiException) {
                throw e;
            }
            throw Object.assign(
                new ApiException<undefined | V1Status>(
                    500,
                    `Error occurred in metrics request: ${e.message}${e.cause ? ': ' + e.cause.message : ''}`,
                    {},
                    {},
                ),
                { cause: e },
            );
        }
    }
}
