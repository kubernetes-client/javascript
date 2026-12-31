import { describe, it, type TestContext } from 'node:test';
import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert';
import mock from 'ts-mockito';

import { V1Namespace, V1NamespaceList, V1ObjectMeta, V1Pod, V1PodList, V1ListMeta } from './api.js';
import { deleteObject, ListWatch, deleteItems, CacheMap, addOrUpdateObject } from './cache.js';
import { KubeConfig } from './config.js';
import { Cluster, Context, User } from './config_types.js';
import { ListPromise } from './informer.js';

import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';
import { Watch } from './watch.js';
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

describe('ListWatchCache', () => {
    it('should throw on unknown update', () => {
        const fake = mock.mock(Watch);
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve({
                    metadata: {
                        resourceVersion: '12345',
                    } as V1ListMeta,
                    items: [],
                } as V1NamespaceList);
            });
        };
        const lw = new ListWatch('/some/path', fake, listFn);
        const verb = 'FOOBAR';
        // The 'as any' is a hack to get around Typescript which prevents an unknown verb from being
        // passed. We want to test for Javascript clients also, where this is possible
        throws(() => (lw as any).on(verb, (obj?: V1Namespace) => {}), {
            message: `Unknown verb: ${verb}`,
        });
    });

    it('should perform basic caching', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'default',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'default',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1PodList;

        const emptyObj = {
            metadata: {
                resourceVersion: '123456',
            } as V1ListMeta,
            items: [
                {
                    metadata: {
                        name: 'name3',
                        namespace: 'default',
                    } as V1ObjectMeta,
                } as V1Pod,
            ],
        } as V1PodList;

        let calls = 0;
        const listFn: ListPromise<V1Pod> = function (): Promise<V1PodList> {
            return new Promise<V1PodList>((resolve, reject) => {
                if (calls++ === 0) {
                    resolve(listObj);
                } else {
                    resolve(emptyObj);
                }
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler, doneHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');
        deepStrictEqual(cache.list(), list);
        deepStrictEqual(cache.list('default'), list);
        deepStrictEqual(cache.list('non-existent'), []);

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
                namespace: 'other',
            } as V1ObjectMeta,
        } as V1Pod);

        strictEqual(cache.list().length, 3);
        notStrictEqual(cache.get('name3'), null);
        strictEqual(cache.list('default').length, 2);
        strictEqual(cache.list('other').length, 1);
        deepStrictEqual(cache.list('non-existent'), []);

        watchHandler('MODIFIED', {
            metadata: {
                name: 'name3',
                namespace: 'other',
                resourceVersion: 'baz',
            } as V1ObjectMeta,
        } as V1Pod);
        strictEqual(cache.list().length, 3);
        const obj3 = cache.get('name3');
        notStrictEqual(obj3, null);
        if (obj3) {
            strictEqual(obj3.metadata!.name, 'name3');
            strictEqual(obj3.metadata!.resourceVersion, 'baz');
        }

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
                namespace: 'default',
            } as V1ObjectMeta,
        } as V1Pod);
        strictEqual(cache.list().length, 2);
        strictEqual(cache.get('name2'), undefined);

        strictEqual(cache.list('default').length, 1);
        strictEqual(cache.list('other').length, 1);

        watchHandler('ADDED', {
            metadata: {
                name: 'name2',
                namespace: 'default',
            } as V1ObjectMeta,
        } as V1Pod);

        const error = new Error('Gone') as Error & { statusCode: number | undefined };
        error.statusCode = 410;
        await doneHandler(error);
        strictEqual(cache.list().length, 1);
        strictEqual(cache.list('default').length, 1);
        deepStrictEqual(cache.list('other'), []);
    });

    it('should perform work as an informer', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');

        const addPromise = new Promise<V1Namespace>((resolve: (V1Namespace) => void) => {
            informer.on('add', (obj?: V1Namespace) => {
                resolve(obj);
            });
        });

        const updatePromise = new Promise<V1Namespace>((resolve: (V1Namespace) => void) => {
            informer.on('update', (obj?: V1Namespace) => {
                resolve(obj);
            });
        });

        const deletePromise = new Promise<V1Namespace>((resolve: (V1Namespace) => void) => {
            informer.on('delete', (obj?: V1Namespace) => {
                resolve(obj);
            });
        });

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
                resourceVersion: 'blah',
            } as V1ObjectMeta,
        } as V1Namespace);

        watchHandler('MODIFIED', {
            metadata: {
                name: 'name3',
                resourceVersion: 'baz',
            } as V1ObjectMeta,
        } as V1Namespace);

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
                resourceVersion: '54321',
            } as V1ObjectMeta,
        } as V1Namespace);

        const [addResult, updateResult, deleteResult] = await Promise.all([
            addPromise,
            updatePromise,
            deletePromise,
        ]);
        deepStrictEqual(addResult.metadata, { name: 'name3', resourceVersion: 'blah' });
        deepStrictEqual(updateResult.metadata, { name: 'name3', resourceVersion: 'baz' });
        deepStrictEqual(deleteResult.metadata, { name: 'name2', resourceVersion: '54321' });
        strictEqual(informer.latestResourceVersion(), '54321');

        watchHandler('BOOKMARK', {
            metadata: {
                resourceVersion: '5454',
            },
        });
        strictEqual(informer.latestResourceVersion(), '5454');
    });

    it('should handle change events correctly', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');

        let count = 0;
        const changePromise = new Promise<boolean>((resolve: (V1Namespace) => void) => {
            informer.on('change', (obj?: V1Namespace) => {
                count++;
                if (count == 3) {
                    resolve(true);
                }
            });
        });

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
            } as V1ObjectMeta,
        } as V1Namespace);

        watchHandler('MODIFIED', {
            metadata: {
                name: 'name3',
                resourceVersion: 'baz',
            } as V1ObjectMeta,
        } as V1Namespace);

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
            } as V1ObjectMeta,
        } as V1Namespace);

        strictEqual(await changePromise, true);
    });

    it('should perform work as an informer with multiple handlers', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: [],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');

        const addPromise = new Promise<V1Namespace>((resolve: (V1Namespace) => void) => {
            informer.on('add', (obj?: V1Namespace) => {
                resolve(obj);
            });
        });

        const addPromise2 = new Promise<V1Namespace>((resolve: (V1Namespace) => void) => {
            informer.on('add', (obj?: V1Namespace) => {
                resolve(obj);
            });
        });

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
            } as V1ObjectMeta,
        } as V1Namespace);

        const [result1, result2] = await Promise.all([addPromise, addPromise2]);
        deepStrictEqual(result1.metadata, { name: 'name3' });
        deepStrictEqual(result2.metadata, { name: 'name3' });
    });

    it('should perform work as an informer with initial list', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                    resourceVersion: '9876',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                    resourceVersion: '8765',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        let promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        const addObjects: V1Namespace[] = [];
        informer.on('add', (obj?: V1Namespace) => addObjects.push(obj!));
        const updateObjects: V1Namespace[] = [];
        informer.on('update', (obj?: V1Namespace) => updateObjects.push(obj!));

        informer.start();
        await promise;
        const [pathOut, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        strictEqual(pathOut, '/some/path');
        deepStrictEqual(addObjects, list);
        deepStrictEqual(updateObjects, []);

        promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        doneHandler(null);
        await promise;
        deepStrictEqual(addObjects, list);
        deepStrictEqual(updateObjects, []);
    });

    it('should perform work as an informer with initial list and delete after', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                    resourceVersion: '9876',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                    resourceVersion: '8765',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const list2: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                    resourceVersion: '9999',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        let promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        const addObjects: V1Namespace[] = [];
        informer.on('add', (obj?: V1Namespace) => addObjects.push(obj!));
        const updateObjects: V1Namespace[] = [];
        informer.on('update', (obj?: V1Namespace) => updateObjects.push(obj!));
        const deleteObjects: V1Namespace[] = [];
        informer.on('delete', (obj?: V1Namespace) => deleteObjects.push(obj!));
        informer.start();
        await promise;
        const [pathOut, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        strictEqual(pathOut, '/some/path');
        deepStrictEqual(addObjects, list);
        deepStrictEqual(updateObjects, []);

        promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        listObj.items = list2;
        const error = new Error('Gone') as Error & { statusCode: number | undefined };
        error.statusCode = 410;
        await doneHandler(error);
        await promise;
        deepStrictEqual(addObjects, list);
        deepStrictEqual(updateObjects, list2);
        deepStrictEqual(deleteObjects, [
            {
                metadata: {
                    name: 'name2',
                    resourceVersion: '8765',
                } as V1ObjectMeta,
            } as V1Namespace,
        ]);
    });

    it('should perform namespace caching', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1PodList;

        const listFn: ListPromise<V1Pod> = function (): Promise<V1PodList> {
            return new Promise<V1PodList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');
        deepStrictEqual(cache.list(), list);

        strictEqual(cache.list('ns1').length, 1);
        strictEqual(cache.list('ns1')[0].metadata!.name, 'name1');

        strictEqual(cache.list('ns2').length, 1);
        strictEqual(cache.list('ns2')[0].metadata!.name, 'name2');

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
                namespace: 'ns3',
            } as V1ObjectMeta,
        } as V1Pod);

        strictEqual(cache.list().length, 3);
        notStrictEqual(cache.get('name3', 'ns3'), null);

        watchHandler('MODIFIED', {
            metadata: {
                name: 'name3',
                namespace: 'ns3',
                resourceVersion: 'baz',
            } as V1ObjectMeta,
        } as V1Pod);
        strictEqual(cache.list().length, 3);
        const obj3 = cache.get('name3', 'ns3');
        notStrictEqual(obj3, null);
        if (obj3) {
            strictEqual(obj3.metadata!.name, 'name3');
            strictEqual(obj3.metadata!.resourceVersion, 'baz');
        }

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
                namespace: 'other-ns',
            } as V1ObjectMeta,
        } as V1Pod);
        strictEqual(cache.list().length, 3);
        notStrictEqual(cache.get('name2'), null);

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
                namespace: 'ns2',
            } as V1ObjectMeta,
        } as V1Pod);
        strictEqual(cache.list().length, 2);
        strictEqual(cache.list('ns2').length, 0);
        strictEqual(cache.get('name2', 'ns2'), undefined);
    });

    it('should perform non-namespace caching', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });
        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;
        const [pathOut, , watchHandler] = mock.capture(fakeWatch.watch).last();
        strictEqual(pathOut, '/some/path');
        deepStrictEqual(cache.list(), list);
        notStrictEqual(cache.get('name1'), null);
        notStrictEqual(cache.get('name2'), null);
        deepStrictEqual(cache.list('ns1'), []);

        watchHandler('ADDED', {
            metadata: {
                name: 'name3',
            } as V1ObjectMeta,
        } as V1Namespace);

        strictEqual(cache.list().length, 3);
        notStrictEqual(cache.get('name3'), null);

        watchHandler('MODIFIED', {
            metadata: {
                name: 'name3',
                resourceVersion: 'baz',
            } as V1ObjectMeta,
        } as V1Namespace);
        strictEqual(cache.list().length, 3);
        const obj3 = cache.get('name3');
        notStrictEqual(obj3, null);
        if (obj3) {
            strictEqual(obj3.metadata!.name, 'name3');
            strictEqual(obj3.metadata!.resourceVersion, 'baz');
        }

        watchHandler('DELETED', {
            metadata: {
                name: 'name2',
            } as V1ObjectMeta,
        } as V1Namespace);
        strictEqual(cache.list().length, 2);
        strictEqual(cache.get('name2', 'ns2'), undefined);
    });

    it('should delete an object correctly', () => {
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const objs: CacheMap<V1Pod> = new Map();
        list.forEach((elt: V1Pod) => {
            addOrUpdateObject(objs, elt);
        });
        deleteObject(objs, {
            metadata: {
                name: 'other',
                namespace: 'ns1',
            },
        } as V1Pod);
        strictEqual(objs.size, 2);
        deleteObject(objs, {
            metadata: {
                name: 'name1',
                namespace: 'ns2',
            },
        } as V1Pod);
        strictEqual(objs.size, 2);
        deleteObject(objs, {
            metadata: {
                name: 'name1',
                namespace: 'ns1',
            },
        } as V1Pod);
        strictEqual(objs.size, 1);
    });

    it('should not call handlers which have been unregistered', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const watchCalled = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(resolve);
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);

        const addedList1: V1Namespace[] = [];
        const addToList1Fn = function (obj?: V1Namespace) {
            addedList1.push(obj!);
        };
        const addedList2: V1Namespace[] = [];
        const addToList2Fn = function (obj?: V1Namespace) {
            addedList2.push(obj!);
        };

        informer.start();

        await watchCalled;
        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();

        informer.on('add', addToList1Fn);
        informer.on('add', addToList2Fn);

        watchHandler('ADDED', {
            metadata: {
                name: 'name1',
            } as V1ObjectMeta,
        } as V1Namespace);

        informer.off('add', addToList2Fn);

        watchHandler('ADDED', {
            metadata: {
                name: 'name2',
            } as V1ObjectMeta,
        } as V1Namespace);

        strictEqual(addedList1.length, 2);
        strictEqual(addedList2.length, 1);
    });

    it('should unregister three verbs on "change"', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const watchCalled = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(resolve);
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);

        const changeList1: V1Namespace[] = [];
        const changeToList1Fn = function (obj?: V1Namespace) {
            changeList1.push(obj!);
        };
        const changeList2: V1Namespace[] = [];
        const changeToList2Fn = function (obj?: V1Namespace) {
            changeList2.push(obj!);
        };

        informer.start();

        await watchCalled;
        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();

        informer.on('change', changeToList1Fn);
        informer.on('change', changeToList2Fn);

        ['ADDED', 'DELETED', 'MODIFIED'].forEach((verb) => {
            watchHandler(verb, {
                metadata: {
                    name: 'name1',
                } as V1ObjectMeta,
            } as V1Namespace);
        });
        strictEqual(changeList1.length, 3);
        strictEqual(changeList2.length, 3);

        informer.off('change', changeToList2Fn);

        ['ADDED', 'DELETED', 'MODIFIED'].forEach((verb) => {
            watchHandler(verb, {
                metadata: {
                    name: 'name2',
                } as V1ObjectMeta,
            } as V1Namespace);
        });

        strictEqual(changeList1.length, 6);
        strictEqual(changeList2.length, 3);
    });

    it('should throw on unknown verbs', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);

        throws(() => {
            informer.on('random' as any /* trick Typescript to allow this */, (obj) => {});
        }, Error('Unknown verb: random'));
        throws(() => {
            informer.off('random' as any /* trick Typescript to allow this */, (obj) => {});
        }, Error('Unknown verb: random'));
    });

    it('should handle off with callbacks that are not registered', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        informer.off('add', (obj) => {});
        // No assertion because we're just looking to see if it throws.
    });

    it('mutating handlers in a callback should not affect those which remain', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const watchCalled = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(resolve);
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);

        const addedList: V1Namespace[] = [];
        const addToListFn = function (obj?: V1Namespace) {
            addedList.push(obj!);
        };
        const removeSelf = function () {
            informer.off('add', removeSelf);
        };

        informer.start();

        await watchCalled;
        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();

        informer.on('add', removeSelf);
        informer.on('add', addToListFn);

        watchHandler('ADDED', {
            metadata: {
                name: 'name1',
            } as V1ObjectMeta,
        } as V1Namespace);

        strictEqual(addedList.length, 1);
    });

    it('should resolve start promise after seeding the cache', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                // setImmediate will defer the resolve to the next message loop to keep the list from being immediately available
                setImmediate(() => {
                    resolve(listObj);
                });
            });
        };
        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        const startPromise: Promise<void> = cache.start();
        strictEqual(cache.list().length, 0);
        await startPromise;
        strictEqual(cache.list().length, 2);
    });

    it('should only call update handlers once', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                resolve(listObj);
            });
        };
        const watchCalled = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(resolve);
        });
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);

        const addedList1: V1Namespace[] = [];
        const addToList1Fn = function (obj?: V1Namespace) {
            addedList1.push(obj!);
        };
        const addedList2: V1Namespace[] = [];
        const addToList2Fn = function (obj?: V1Namespace) {
            addedList2.push(obj!);
        };

        informer.start();

        await watchCalled;
        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();

        let adds = 0;
        informer.on('add', () => adds++);
        informer.on('add', addToList1Fn);
        informer.on('add', addToList2Fn);

        watchHandler('ADDED', {
            metadata: {
                name: 'name1',
                namespace: 'something',
            } as V1ObjectMeta,
        } as V1Namespace);

        informer.off('add', addToList2Fn);

        watchHandler('ADDED', {
            metadata: {
                name: 'name2',
                namespace: 'something',
            } as V1ObjectMeta,
        } as V1Namespace);

        strictEqual(adds, 2);
        strictEqual(addedList1.length, 2);
        strictEqual(addedList2.length, 1);
    });

    it('should not auto-restart after explicitly stopping until restarted again', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());

        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        await cache.start();

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        // stop the informer
        await cache.stop();

        await doneHandler(null);

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).once();

        // restart the informer
        await cache.start();

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).twice();
    });

    it('does not auto-restart after a non-retryable error', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());

        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        await cache.start();

        let errorEmitted = false;
        cache.on('error', () => (errorEmitted = true));

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        const error = Object.assign(new Error('Bad Request'), { statusCode: 400 });
        await doneHandler(error);

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).once();
        strictEqual(errorEmitted, true);
    });

    it('should emit an error and retry when a reconnect cannot start the watch', async () => {
        const fakeWatch = mock.mock(Watch);
        const listFn: ListPromise<V1Pod> = async () =>
            ({ metadata: { resourceVersion: '12345' }, items: [] }) as V1PodList;
        const error = Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
        mock.when(fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()))
            .thenResolve(new AbortController())
            .thenReject(error)
            .thenResolve(new AbortController());

        const delays: number[] = [];
        const informer = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            false,
            undefined,
            undefined,
            {
                delayFn: async (ms: number) => {
                    delays.push(ms);
                },
                randFn: () => 0,
            },
        );
        const errors: any[] = [];
        informer.on('error', (err) => errors.push(err));
        await informer.start();

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();
        await doneHandler(null);

        deepStrictEqual(errors, [error]);
        strictEqual(delays.length, 1);
        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thrice();
    });

    it('should not retry a failed reconnect after the informer is stopped', async () => {
        const fakeWatch = mock.mock(Watch);
        const listFn: ListPromise<V1Pod> = async () =>
            ({ metadata: { resourceVersion: '12345' }, items: [] }) as V1PodList;
        mock.when(fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()))
            .thenResolve(new AbortController())
            .thenReject(new Error('no such file or directory'));

        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        let errorCalls = 0;
        informer.on('error', () => {
            errorCalls++;
            informer.stop();
        });
        await informer.start();

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();
        await doneHandler(null);

        strictEqual(errorCalls, 1);
        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).twice();
    });

    it('should reject start() when the first watch cannot be started', async () => {
        const fakeWatch = mock.mock(Watch);
        const listFn: ListPromise<V1Pod> = async () =>
            ({ metadata: { resourceVersion: '12345' }, items: [] }) as V1PodList;
        const error = new Error('no such file or directory');
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenReject(error);

        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        await rejects(informer.start(), error);
    });

    it('should not re-list if the watch can be restarted from the latest resourceVersion', async () => {
        let listCalls = 0;
        const fakeWatch = mock.mock(Watch);
        const list: V1Namespace[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                listCalls++;
                resolve(listObj);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        await informer.start();

        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();
        watchHandler(
            'ADDED',
            {
                metadata: {
                    name: 'name3',
                    resourceVersion: '23456',
                } as V1ObjectMeta,
            } as V1Namespace,
            { type: 'ADDED', metadata: { resourceVersion: '23456' } },
        );

        await informer.stop();
        await informer.start();
        strictEqual(listCalls, 1);
    });

    it('should list if the watch cannot be restarted from the latest resourceVersion', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        let listCalls = 0;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                listCalls++;
                resolve(listObj);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());

        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        await informer.start();

        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();
        watchHandler(
            'ADDED',
            {
                metadata: {
                    name: 'name3',
                    resourceVersion: '23456',
                } as V1ObjectMeta,
            } as V1Namespace,
            { type: 'ADDED', metadata: { resourceVersion: '23456' } },
        );

        await informer.stop();

        let errorEmitted = false;
        informer.on('error', () => (errorEmitted = true));

        await informer.start();

        const [, , watchHandler2, doneHandler] = mock.capture(fakeWatch.watch).last();

        const object = {
            kind: 'Status',
            apiVersion: 'v1',
            metadata: {},
            status: 'Failure',
            message: 'too old resource version: 12345 (1234)',
            reason: 'Expired',
            code: 410,
        };
        await watchHandler2('ERROR', object, { type: 'ERROR', object });
        await doneHandler(null);

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thrice();
        strictEqual(errorEmitted, false);
        strictEqual(listCalls, 2);
    });

    it('should list if the watch errors from the last version', async () => {
        const fakeWatch = mock.mock(Watch);

        let listCalls = 0;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                listCalls++;
                resolve({
                    metadata: {
                        resourceVersion: '12345',
                    } as V1ListMeta,
                    items: [],
                } as V1NamespaceList);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());

        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        await informer.start();

        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();
        watchHandler(
            'ADDED',
            {
                metadata: {
                    name: 'name3',
                    resourceVersion: '23456',
                } as V1ObjectMeta,
            } as V1Namespace,
            { type: 'ADDED', metadata: { resourceVersion: '23456' } },
        );

        await informer.stop();

        let errorEmitted = false;
        informer.on('error', () => (errorEmitted = true));

        await informer.start();

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        const error = new Error('Gone') as Error & { statusCode: number | undefined };
        error.statusCode = 410;
        await doneHandler(error);

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thrice();
        strictEqual(errorEmitted, false);
        strictEqual(listCalls, 2);
    });

    it('should list if the watch cannot be restarted from the latest resourceVersion with an ERROR event', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        let listCalls = 0;
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve) => {
                listCalls++;
                resolve(listObj);
            });
        };
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(async () => new AbortController());

        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);

        await informer.start();

        const [, , watchHandler] = mock.capture(fakeWatch.watch).last();
        watchHandler(
            'ADDED',
            {
                metadata: {
                    name: 'name3',
                } as V1ObjectMeta,
            } as V1Namespace,
            { metadata: { resourceVersion: '23456' } },
        );

        await informer.stop();
        strictEqual(listCalls, 1);
        listCalls = 0;

        let errorEmitted = false;
        informer.on('error', () => (errorEmitted = true));

        await informer.start();

        const [, , watchHandler2, doneHandler] = mock.capture(fakeWatch.watch).last();
        watchHandler2('ERROR', {
            code: 410,
        });
        await doneHandler(undefined);
        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thrice();
        strictEqual(errorEmitted, false);
        strictEqual(listCalls, 2);
    });

    it('should send label selector', async (t) => {
        const APP_LABEL_SELECTOR = 'app=foo';

        const list: V1Namespace[] = [
            {
                metadata: {
                    name: 'name1',
                    labels: {
                        app: 'foo',
                    },
                } as V1ObjectMeta,
            } as V1Namespace,
            {
                metadata: {
                    name: 'name2',
                    labels: {
                        app: 'foo',
                    },
                } as V1ObjectMeta,
            } as V1Namespace,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };

        const kc = new KubeConfig();
        Object.assign(kc, fakeConfig);
        const watch = new Watch(kc);

        const path = '/some/path';

        const informer = new ListWatch(path, watch, listFn, false, APP_LABEL_SELECTOR);

        const originalDispatcher = getGlobalDispatcher();
        const mockAgent = new MockAgent();
        setGlobalDispatcher(mockAgent);
        mockAgent.disableNetConnect();

        t.after(async () => {
            await mockAgent.close();
            setGlobalDispatcher(originalDispatcher);
        });

        const pool = mockAgent.get(fakeConfig.clusters[0].server);
        pool.intercept({
            path: `${path}?watch=true&resourceVersion=12345&labelSelector=app%3Dfoo`,
            method: 'GET',
        }).reply(
            200,
            JSON.stringify({
                type: 'ADDED',
                object: {
                    metadata: {
                        name: 'name3',
                        labels: {
                            app: 'foo3',
                        },
                    } as V1ObjectMeta,
                },
            }) + '\n',
        );

        await informer.start();

        const done = deferred<V1Namespace>();

        informer.on('add', done.resolve);

        const value = await done.promise;

        deepStrictEqual(value, {
            metadata: {
                labels: {
                    app: 'foo3',
                },
                name: 'name3',
            },
        });

        await informer.stop();
        mockAgent.assertNoPendingInterceptors();
    });

    it('should apply exponential backoff on repeated reconnects', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        let watchCalls = 0;
        const delayValues: number[] = [];
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                watchCalls++;
                resolve(new AbortController());
                return Promise.resolve(new AbortController());
            });
        });

        // ListWatch is constructed for its side effects (starts watching)
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const cache = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            true,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    delayValues.push(ms);
                    return Promise.resolve();
                },
                // Pin the jitter off so the growth itself can be asserted.
                randFn: () => 0,
            },
        );
        await promise;
        strictEqual(watchCalls, 1);

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        await doneHandler(null);
        strictEqual(watchCalls, 2);
        deepStrictEqual(delayValues, []);

        await doneHandler(null);
        strictEqual(watchCalls, 3);
        deepStrictEqual(delayValues, [800]);

        await doneHandler(null);
        strictEqual(watchCalls, 4);
        deepStrictEqual(delayValues, [800, 1600]);

        await doneHandler(null);
        strictEqual(watchCalls, 5);
        deepStrictEqual(delayValues, [800, 1600, 3200]);
    });

    it('should reset backoff after receiving a watch event', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        const delayValues: number[] = [];
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
                return Promise.resolve(new AbortController());
            });
        });

        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const cache = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            true,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    delayValues.push(ms);
                    return Promise.resolve();
                },
                randFn: () => 0,
            },
        );
        await promise;

        const [, , watchHandler, doneHandler] = mock.capture(fakeWatch.watch).last();

        await doneHandler(null);
        await doneHandler(null);
        deepStrictEqual(delayValues, [800]);

        watchHandler('ADDED', {
            metadata: { name: 'reset', namespace: 'default', resourceVersion: '99' } as V1ObjectMeta,
        } as V1Namespace);

        delayValues.length = 0;
        await doneHandler(null);
        deepStrictEqual(delayValues, []);

        await doneHandler(null);
        deepStrictEqual(delayValues, [800]);
    });

    it('should reconnect on TimeoutError', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        let watchCalls = 0;
        let errorEmitted = false;
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                watchCalls++;
                resolve(new AbortController());
                return Promise.resolve(new AbortController());
            });
        });

        const cache = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            true,
            undefined,
            undefined,
            {
                delayFn: () => Promise.resolve(),
            },
        );
        await promise;
        cache.on('error', () => (errorEmitted = true));
        strictEqual(watchCalls, 1);

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        const timeoutError = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        await doneHandler(timeoutError);
        strictEqual(watchCalls, 2);
        strictEqual(errorEmitted, false);
    });

    it('should reconnect with backoff after a retryable watch error', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        let watchCalls = 0;
        const delays: number[] = [];
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(() => {
            watchCalls++;
            return Promise.resolve(new AbortController());
        });

        const informer = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            false,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                randFn: () => 0,
            },
        );
        const errors: Error[] = [];
        informer.on('error', (err) => errors.push(err));
        await informer.start();

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();
        const error = Object.assign(new Error('Service Unavailable'), { statusCode: 503 });
        await doneHandler(error);

        strictEqual(watchCalls, 2);
        deepStrictEqual(delays, [800]);
        deepStrictEqual(errors, [error]);
    });

    it('should retry the initial list with backoff after a retryable error', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;
        const error = Object.assign(new Error('Too Many Requests'), { code: 429 });
        let listCalls = 0;
        const listFn: ListPromise<V1Namespace> = () => {
            listCalls++;
            return listCalls === 1 ? Promise.reject(error) : Promise.resolve(listObj);
        };
        const delays: number[] = [];
        let watchCalls = 0;
        mock.when(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).thenCall(() => {
            watchCalls++;
            return Promise.resolve(new AbortController());
        });

        const informer = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            false,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    delays.push(ms);
                    return Promise.resolve();
                },
                randFn: () => 0,
            },
        );
        const errors: Error[] = [];
        informer.on('error', (err) => errors.push(err));

        await informer.start();

        strictEqual(listCalls, 2);
        strictEqual(watchCalls, 1);
        deepStrictEqual(delays, [800]);
        deepStrictEqual(errors, [error]);
    });

    function lifecycleCache(
        t: TestContext,
        options: {
            list?: ListPromise<V1Namespace>;
            delay?: () => Promise<void>;
            connect?: (controller: AbortController) => Promise<AbortController>;
        } = {},
    ) {
        const watches: {
            controller: AbortController;
            event: Parameters<Watch['watch']>[2];
            done: Parameters<Watch['watch']>[3];
        }[] = [];
        const watch = new Watch(new KubeConfig());
        t.mock.method(watch, 'watch', async (_path, _query, event, done) => {
            const controller = new AbortController();
            watches.push({ controller, event, done });
            return options.connect ? options.connect(controller) : controller;
        });
        const informer = new ListWatch<V1Namespace>(
            '/some/path',
            watch,
            options.list ?? (async () => ({ metadata: { resourceVersion: '12345' }, items: [] })),
            false,
            undefined,
            undefined,
            { delayFn: options.delay ?? (() => Promise.resolve()), randFn: () => 0 },
        );
        t.after(() => informer.stop());
        return { informer, watches };
    }

    it('should discard a pending retry after stopping and starting again', async (t) => {
        const retryGate = deferred();
        const retryEntered = deferred();
        const { informer, watches } = lifecycleCache(t, {
            delay: () => {
                retryEntered.resolve();
                return retryGate.promise;
            },
        });
        await informer.start();
        const oldWatch = watches[0];
        const retry = oldWatch.done({ statusCode: 503 });
        await retryEntered.promise;

        await informer.stop();
        await informer.start();

        // The old retry must not see the new run's stopped=false as permission to reconnect.
        retryGate.resolve();
        await retry;
        strictEqual(watches.length, 2);
        strictEqual(oldWatch.controller.signal.aborted, true);
        strictEqual(watches[1].controller.signal.aborted, false);

        // Late callbacks must not mutate or stop the new run either.
        oldWatch.event('ADDED', { metadata: { name: 'stale-event', resourceVersion: '99999' } });
        await oldWatch.done(null);
        strictEqual(informer.get('stale-event'), undefined);
        strictEqual(watches[1].controller.signal.aborted, false);
        await informer.stop();
        ok(watches.every(({ controller }) => controller.signal.aborted));
    });

    it('should discard a retried relist that completes after stopping', async (t) => {
        const pendingList = deferred<V1NamespaceList>();
        const listEntered = deferred();
        let listCalls = 0;
        const { informer, watches } = lifecycleCache(t, {
            list: async () => {
                listCalls++;
                if (listCalls === 1) {
                    return { metadata: { resourceVersion: '12345' }, items: [] };
                }
                if (listCalls === 2) {
                    throw Object.assign(new Error('Service Unavailable'), { statusCode: 503 });
                }
                listEntered.resolve();
                return pendingList.promise;
            },
        });
        const changes: V1Namespace[] = [];
        informer.on('change', (obj) => changes.push(obj));
        await informer.start();
        const reconnecting = watches[0].done({ statusCode: 410 });
        await listEntered.promise;
        await informer.stop();

        // This successful LIST follows a retry, which used to bypass the final stopped check.
        pendingList.resolve({
            metadata: { resourceVersion: '23456' },
            items: [{ metadata: { name: 'late-result', resourceVersion: '23456' } }],
        });
        await reconnecting;
        strictEqual(listCalls, 3);
        strictEqual(watches.length, 1);
        strictEqual(watches[0].controller.signal.aborted, true);
        strictEqual(informer.get('late-result'), undefined);
        deepStrictEqual(changes, []);
    });

    for (const restart of [false, true]) {
        it(`should abort a pending watch that connects after ${restart ? 'restarting' : 'stopping'}`, async (t) => {
            const pendingWatch = deferred<AbortController>();
            const watchEntered = deferred();
            const { informer, watches } = lifecycleCache(t, {
                connect: async (controller) => {
                    if (watches.length === 1) {
                        watchEntered.resolve();
                        return pendingWatch.promise;
                    }
                    return controller;
                },
            });
            const starting = informer.start();
            await watchEntered.promise;
            await informer.stop();
            if (restart) {
                await informer.start();
            }

            // stop() could not abort this controller because watch() had not returned it yet.
            pendingWatch.resolve(watches[0].controller);
            await starting;
            strictEqual(watches[0].controller.signal.aborted, true);
            strictEqual(watches.length, restart ? 2 : 1);
            if (restart) {
                strictEqual(watches[1].controller.signal.aborted, false);
                await informer.stop();
                strictEqual(watches[1].controller.signal.aborted, true);
            }
        });
    }

    it('should not back off between repeated TimeoutErrors', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        let watchCalls = 0;
        const delayValues: number[] = [];
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                watchCalls++;
                resolve(new AbortController());
                return Promise.resolve(new AbortController());
            });
        });

        // ListWatch is constructed for its side effects (starts watching)
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const cache = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            true,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    delayValues.push(ms);
                    return Promise.resolve();
                },
                randFn: () => 0,
            },
        );
        await promise;
        strictEqual(watchCalls, 1);

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        const timeoutError = () =>
            new DOMException('The operation was aborted due to timeout', 'TimeoutError');

        await doneHandler(timeoutError());
        await doneHandler(timeoutError());
        await doneHandler(timeoutError());

        strictEqual(watchCalls, 4);
        deepStrictEqual(delayValues, []);

        // Backoff is still applied to non-timeout reconnects.
        await doneHandler(null);
        deepStrictEqual(delayValues, [800]);
    });

    // Builds a cache whose delay, clock and randomness are all observable, so
    // the backoff can be driven deterministically.
    async function setupBackoffCache(opts: { delays: number[]; now?: () => number; rand?: () => number }) {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: { resourceVersion: '12345' } as V1ListMeta,
            items: [] as V1Namespace[],
        } as V1NamespaceList;
        const listFn: ListPromise<V1Namespace> = () => Promise.resolve(listObj);

        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
                return Promise.resolve(new AbortController());
            });
        });

        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const cache = new ListWatch(
            '/some/path',
            mock.instance(fakeWatch),
            listFn,
            true,
            undefined,
            undefined,
            {
                delayFn: (ms: number) => {
                    opts.delays.push(ms);
                    return Promise.resolve();
                },
                nowFn: opts.now,
                randFn: opts.rand,
            },
        );
        await promise;
        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();
        return { done: doneHandler };
    }

    it('should spread the backoff over a jittered range', async () => {
        // Full jitter: each delay lands in [level, 2*level). Two clients that
        // failed together therefore do not retry together.
        const low: number[] = [];
        const high: number[] = [];
        const lowCache = await setupBackoffCache({ delays: low, rand: () => 0 });
        const highCache = await setupBackoffCache({ delays: high, rand: () => 0.999 });

        for (let i = 0; i < 3; i++) {
            await lowCache.done(null);
            await highCache.done(null);
        }

        deepStrictEqual(low, [800, 1600]);
        ok(high[0] > 800 && high[0] < 1600, `expected [800, 1600), got ${high[0]}`);
        ok(high[1] > 1600 && high[1] < 3200, `expected [1600, 3200), got ${high[1]}`);
    });

    it('should cap the backoff and reset it once idle', async () => {
        const delays: number[] = [];
        let now = 0;
        const h = await setupBackoffCache({ delays, now: () => now, rand: () => 0 });

        for (let i = 0; i < 12; i++) {
            await h.done(null);
        }
        strictEqual(delays[delays.length - 1], 30000, 'expected the delay to cap at 30s');

        // Two idle minutes means the previous failures no longer count.
        now += 120000;
        await h.done(null);
        strictEqual(delays[delays.length - 1], 30000, 'the pending delay is still the capped one');
        await h.done(null);
        strictEqual(delays[delays.length - 1], 800, 'expected the backoff to start over');
    });
});

describe('delete items', () => {
    it('should remove correctly', () => {
        const listA: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listB: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name3',
                    namespace: 'ns3',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const expected: V1Pod[] = [
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const pods: V1Pod[] = [];

        const objs: CacheMap<V1Pod> = new Map();
        listA.forEach((elt) => {
            addOrUpdateObject(objs, elt);
        });

        deleteItems(objs, listB, [(obj?: V1Pod) => pods.push(obj!)]);
        deepStrictEqual(pods, expected);
    });

    it('should call the connect handler', async () => {
        const fakeWatch = mock.mock(Watch);
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: [],
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const informer = new ListWatch('/some/path', mock.instance(fakeWatch), listFn, false);
        const connectPromise = new Promise<boolean>((resolve: (boolean) => void) => {
            informer.on('connect', (obj?: V1Namespace) => {
                resolve(true);
            });
        });
        informer.start();

        strictEqual(await connectPromise, true);
    });

    it('calls connect after manually restarting from a non-retryable error', async () => {
        const fakeWatch = mock.mock(Watch);
        const list: V1Pod[] = [
            {
                metadata: {
                    name: 'name1',
                    namespace: 'ns1',
                } as V1ObjectMeta,
            } as V1Pod,
            {
                metadata: {
                    name: 'name2',
                    namespace: 'ns2',
                } as V1ObjectMeta,
            } as V1Pod,
        ];
        const listObj = {
            metadata: {
                resourceVersion: '12345',
            } as V1ListMeta,
            items: list,
        } as V1NamespaceList;

        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                resolve(listObj);
            });
        };
        const promise = new Promise((resolve) => {
            mock.when(
                fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
            ).thenCall(() => {
                resolve(new AbortController());
            });
        });

        const cache = new ListWatch('/some/path', mock.instance(fakeWatch), listFn);
        await promise;

        let errorEmitted = false;
        cache.on('error', () => (errorEmitted = true));

        const [, , , doneHandler] = mock.capture(fakeWatch.watch).last();

        const error = Object.assign(new Error('Bad Request'), { statusCode: 400 });
        await doneHandler(error);

        mock.verify(
            fakeWatch.watch(mock.anything(), mock.anything(), mock.anything(), mock.anything()),
        ).once();
        strictEqual(errorEmitted, true);

        const connectPromise = new Promise<boolean>((resolve: (boolean) => void) => {
            cache.on('connect', (obj?: V1Namespace) => {
                resolve(true);
            });
        });
        cache.start();

        strictEqual(await connectPromise, true);
    });

    it('should correctly handle errors in the initial list', async () => {
        const fake = mock.mock(Watch);
        const requestErr = Object.assign(Error('request failed'), { statusCode: 400 });
        const listFn: ListPromise<V1Namespace> = function (): Promise<V1NamespaceList> {
            return new Promise<V1NamespaceList>((resolve, reject) => {
                reject(requestErr);
            });
        };
        const lw = new ListWatch('/some/path', fake, listFn);
        let gotErr: Error | null = null;
        const errCalled = new Promise<void>((resolve, reject) => {
            lw.on('error', (err) => {
                gotErr = err;
                resolve();
            });
        });
        await lw.start();
        await errCalled;
        strictEqual(gotErr, requestErr);
    });
});
