import { afterEach, beforeEach, describe, it } from 'node:test';
import { notStrictEqual, strictEqual } from 'node:assert';
import { OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { base64url } from 'rfc4648';

import { User } from './config_types.js';
import { OpenIDConnectAuth } from './oidc_auth.js';

function encode(value: string): string {
    return base64url.stringify(new TextEncoder().encode(value));
}

function makeJWT(header: string, payload: object, signature: string): string {
    return encode(header) + '.' + encode(JSON.stringify(payload)) + '.' + encode(signature);
}

describe('OIDCAuth', () => {
    let auth: OpenIDConnectAuth;
    beforeEach(() => {
        auth = new OpenIDConnectAuth();
    });

    it('should correctly parse a JWT', () => {
        const jwt = OpenIDConnectAuth.decodeJWT(
            'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.5mhBHqs5_DTLdINd9p5m7ZJ6XD0Xc55kIaCRY5r6HRA',
        );
        notStrictEqual(jwt, null);
    });

    it('should correctly parse time from token', () => {
        const time = Math.floor(Date.now() / 1000);
        const token = makeJWT('{}', { exp: time }, 'fake');
        const timeOut = OpenIDConnectAuth.expirationFromToken(token);

        strictEqual(timeOut, time);
    });

    it('should be true for oidc user', () => {
        const user = {
            authProvider: {
                name: 'oidc',
            },
        } as User;

        strictEqual(auth.isAuthProvider(user), true);
    });

    it('should be false for other user', () => {
        const user = {
            authProvider: {
                name: 'azure',
            },
        } as User;

        strictEqual(auth.isAuthProvider(user), false);
    });

    it('should be false for null user.authProvider', () => {
        const user = {} as User;

        strictEqual(auth.isAuthProvider(user), false);
    });

    it('authorization should be undefined if token missing', async () => {
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, undefined);
    });

    it('authorization should be undefined if client-id missing', async () => {
        const past = 100;
        const token = makeJWT('{}', { exp: past }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, undefined);
    });

    it('authorization should be work if client-secret missing', async () => {
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': 'fakeToken',
                    'client-id': 'id',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        (auth as any).currentTokenExpiration = Date.now() / 1000 + 1000;
        await auth.applyAuthentication(user, opts, {});
        strictEqual(opts.headers.Authorization, 'Bearer fakeToken');
    });

    it('authorization should be undefined if refresh-token missing', async () => {
        const past = 100;
        const token = makeJWT('{}', { exp: past }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, undefined);
    });

    it('authorization should work if refresh-token missing but token is unexpired', async () => {
        const future = Date.now() / 1000 + 1000000;
        const token = makeJWT('{}', { exp: future }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
    });

    it('authorization should be undefined if idp-issuer-url missing', async () => {
        const past = 100;
        const token = makeJWT('{}', { exp: past }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts, {});
        strictEqual(opts.headers.Authorization, undefined);
    });

    it('return token when it is still active', async () => {
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': 'fakeToken',
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        (auth as any).currentTokenExpiration = Date.now() / 1000 + 1000;
        await auth.applyAuthentication(user, opts, {});
        strictEqual(opts.headers.Authorization, 'Bearer fakeToken');
    });

    it('return new token when the current expired', async () => {
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': 'fakeToken',
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        (auth as any).currentTokenExpiration = Date.now() / 1000 - 5000;
        const newExpiration = Date.now() / 1000 + 120;
        await auth.applyAuthentication(user, opts, {
            refresh: async (token) => {
                return {
                    expires_at: newExpiration,
                    id_token: 'newToken',
                    refresh_token: 'newRefreshToken',
                };
            },
        });
        strictEqual(opts.headers.Authorization, 'Bearer newToken');
        strictEqual((auth as any).currentTokenExpiration, newExpiration);
        // Check also the new refresh token sticks in the user config
        strictEqual(user.authProvider.config['refresh-token'], 'newRefreshToken');
    });

    it('return a new token when the its the first time we see this user', async () => {
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': 'fakeToken',
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'refresh-token': 'refreshtoken',
                    'idp-issuer-url': 'https://www.google.com/',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        const newExpiration = Date.now() / 1000 + 120;
        (auth as any).currentTokenExpiration = 0;
        await auth.applyAuthentication(user, opts, {
            refresh: async (token) => {
                return {
                    expires_at: newExpiration,
                    id_token: 'newToken',
                };
            },
        });
        strictEqual(opts.headers.Authorization, 'Bearer newToken');
        strictEqual((auth as any).currentTokenExpiration, newExpiration);
    });

    describe('refresh through the identity provider', () => {
        const issuer = 'https://idp.example.com';
        let realFetch: typeof globalThis.fetch;
        let tokenRequests: number;

        function stubIdp(tokenResponse: () => object): void {
            tokenRequests = 0;
            globalThis.fetch = (async (input: string | URL | Request) => {
                const url = input instanceof Request ? input.url : input.toString();
                const json = (body: object) =>
                    new Response(JSON.stringify(body), {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    });
                if (url === `${issuer}/.well-known/openid-configuration`) {
                    return json({ issuer, token_endpoint: `${issuer}/token` });
                }
                if (url === `${issuer}/token`) {
                    tokenRequests++;
                    return json(tokenResponse());
                }
                return new Response('not found', { status: 404 });
            }) as typeof globalThis.fetch;
        }

        function idToken(exp: number): string {
            const now = Math.floor(Date.now() / 1000);
            return makeJWT(
                '{"alg":"RS256"}',
                { iss: issuer, aud: 'id', sub: 'user', iat: now, exp },
                'signature',
            );
        }

        function oidcUser(refreshToken: string): User {
            return {
                authProvider: {
                    name: 'oidc',
                    config: {
                        'id-token': idToken(Math.floor(Date.now() / 1000) - 60),
                        'client-id': 'id',
                        'refresh-token': refreshToken,
                        'idp-issuer-url': issuer,
                    },
                },
            } as User;
        }

        async function authorize(user: User): Promise<string | undefined> {
            const headers = {} as OutgoingHttpHeaders;
            await auth.applyAuthentication(user, { headers } as https.RequestOptions);
            return headers.Authorization as string | undefined;
        }

        beforeEach(() => {
            realFetch = globalThis.fetch;
        });

        afterEach(() => {
            globalThis.fetch = realFetch;
        });

        it('uses a refreshed token until it expires', async () => {
            const fresh = idToken(Math.floor(Date.now() / 1000) + 3600);
            stubIdp(() => ({
                access_token: 'access',
                token_type: 'Bearer',
                expires_in: 3600,
                id_token: fresh,
                refresh_token: 'rotated',
            }));
            const user = oidcUser('refreshtoken');

            strictEqual(await authorize(user), `Bearer ${fresh}`);
            strictEqual(await authorize(user), `Bearer ${fresh}`);
            strictEqual(tokenRequests, 1);
            strictEqual(user.authProvider.config['refresh-token'], 'rotated');
        });

        it('keeps the refresh token when the provider does not send a new one', async () => {
            stubIdp(() => ({
                access_token: 'access',
                token_type: 'Bearer',
                expires_in: 3600,
                id_token: idToken(Math.floor(Date.now() / 1000) + 3600),
            }));
            const user = oidcUser('refreshtoken');

            await authorize(user);
            strictEqual(user.authProvider.config['refresh-token'], 'refreshtoken');
        });
    });

    it('should work with idp-certificate-authority-data', async () => {
        const future = Date.now() / 1000 + 1000000;
        const token = makeJWT('{}', { exp: future }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'idp-issuer-url': 'https://idp.example.com/',
                    'idp-certificate-authority-data': 'LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        // Should succeed with custom CA (token not expired)
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
    });

    it('should work with idp-certificate-authority file', async () => {
        const future = Date.now() / 1000 + 1000000;
        const token = makeJWT('{}', { exp: future }, 'fake');
        const user = {
            authProvider: {
                name: 'oidc',
                config: {
                    'id-token': token,
                    'client-id': 'id',
                    'client-secret': 'clientsecret',
                    'idp-issuer-url': 'https://idp.example.com/',
                    'idp-certificate-authority': '/path/to/ca.crt',
                },
            },
        } as User;

        const opts = {} as https.RequestOptions;
        opts.headers = {} as OutgoingHttpHeaders;
        await auth.applyAuthentication(user, opts);
        // Should succeed with custom CA (token not expired)
        strictEqual(opts.headers.Authorization, `Bearer ${token}`);
    });
});
