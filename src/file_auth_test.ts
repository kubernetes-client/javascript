import { describe, it } from 'node:test';
import { strictEqual } from 'node:assert';
import { OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import mockfs from 'mock-fs';

import { User } from './config_types.js';
import { FileAuth } from './file_auth.js';

describe('FileAuth', () => {
    it('should refresh when null', async () => {
        const auth = new FileAuth();
        (auth as any).token = null;
        const token = 'test';
        mockfs({
            '/path/to/fake/dir': {
                'token.txt': token,
            },
        });
        const user = {
            authProvider: {
                config: {
                    tokenFile: '/path/to/fake/dir/token.txt',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;

        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
        mockfs.restore();
    });
    it('should refresh when expired', async () => {
        const auth = new FileAuth();
        (auth as any).token = 'other';
        (auth as any).tokenFile = '/path/to/fake/dir/token.txt';
        (auth as any).lastRead = new Date(1970, 1, 1);
        const token = 'test';
        mockfs({
            '/path/to/fake/dir': {
                'token.txt': token,
            },
        });
        const user = {
            authProvider: {
                config: {
                    tokenFile: '/path/to/fake/dir/token.txt',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;

        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
        mockfs.restore();
    });
    it('should claim correctly', async () => {
        const auth = new FileAuth();
        const token = 'test';
        (auth as any).token = 'other';
        mockfs({
            '/path/to/fake/dir': {
                'token.txt': token,
            },
        });
        const user = {
            authProvider: {
                config: {
                    tokenFile: '/path/to/fake/dir/token.txt',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;

        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);

        // Remove the file, but shouldn't matter b/c token is cached.
        mockfs({});

        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
        mockfs.restore();
    });
    it('should not reuse the token of another token file', async () => {
        const auth = new FileAuth();
        mockfs({
            '/path/to/fake/dir': {
                'a.txt': 'token-a',
                'b.txt': 'token-b',
            },
        });
        const authorizationFor = async (tokenFile: string) => {
            const user = { authProvider: { config: { tokenFile } } } as User;
            const opts = { headers: {} as OutgoingHttpHeaders } as https.RequestOptions;
            await auth.applyAuthentication(user, opts);
            return (opts.headers as OutgoingHttpHeaders).Authorization;
        };

        try {
            strictEqual(await authorizationFor('/path/to/fake/dir/a.txt'), 'Bearer token-a');
            strictEqual(await authorizationFor('/path/to/fake/dir/b.txt'), 'Bearer token-b');
            strictEqual(await authorizationFor('/path/to/fake/dir/a.txt'), 'Bearer token-a');
        } finally {
            mockfs.restore();
        }
    });
    it('should trim the trailing newline of the token file', async () => {
        const auth = new FileAuth();
        mockfs({
            '/path/to/fake/dir': {
                'token.txt': 'test\n',
            },
        });
        const user = {
            authProvider: {
                config: {
                    tokenFile: '/path/to/fake/dir/token.txt',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;

        await auth.applyAuthentication(user, opts);
        mockfs.restore();
        strictEqual(opts.headers.Authorization, 'Bearer test');
    });
});
