---
slug: /
sidebar_position: 1
---

# Introduction

The Kubernetes JavaScript Client is the official Node.js client for interacting with Kubernetes clusters. It's written in TypeScript and provides a powerful, type-safe way to manage Kubernetes resources from your Node.js applications.

## Installation

Install the client using npm:

```bash
npm install @kubernetes/client-node
```

## Quick Start

The following example shows how to load your default KubeConfig and list all pods in the `default` namespace.

```typescript
import * as k8s from '@kubernetes/client-node';

const kc = new k8s.KubeConfig();
kc.loadFromDefault();

const k8sApi = kc.makeApiClient(k8s.CoreV1Api);

async function listPods() {
    try {
        const res = await k8sApi.listNamespacedPod({ namespace: 'default' });
        console.log(
            'Pods:',
            res.items.map((pod) => pod.metadata?.name),
        );
    } catch (err) {
        console.error('Error:', err);
    }
}

listPods();
```

## KubeConfig Methods

The `KubeConfig` class provides several ways to load your configuration:

- `loadFromDefault()`: Loads from the default location (`~/.kube/config` or service account)
- `loadFromFile(path)`: Loads from a specific file
- `loadFromString(content)`: Loads from a YAML string
- `loadFromOptions(options)`: Loads from a programmatic object
- `loadFromCluster()`: Specifically for running inside a cluster (Service Account)

## Compatibility

Client and Kubernetes version numbers do not match. To find the API specification used to generate your client, see the [Kubernetes API targets by client version](https://github.com/kubernetes-client/javascript/blob/main/README.md#generated-kubernetes-api-targets). Compatibility with a particular cluster depends on the APIs your application uses.

## Links

- [SDK Reference](/sdk)
- [Kubernetes API Reference](https://kubernetes.io/docs/reference/)
- [GitHub Repository](https://github.com/kubernetes-client/javascript)
