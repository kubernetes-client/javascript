import fs from 'node:fs';
import https from 'node:https';

import { Authenticator } from './auth.js';
import { User } from './config_types.js';

export class FileAuth implements Authenticator {
    private token: string | null = null;
    // The file that token was read from.
    private tokenFile: string | null = null;
    private lastRead: Date | null = null;

    public isAuthProvider(user: User): boolean {
        return user.authProvider && user.authProvider.config && user.authProvider.config.tokenFile;
    }

    public async applyAuthentication(user: User, opts: https.RequestOptions): Promise<void> {
        const tokenFile = user.authProvider.config.tokenFile;
        // One instance serves every user of a KubeConfig, so the cached token is
        // only valid for the file it was read from.
        if (this.token == null || this.tokenFile !== tokenFile || this.isTokenExpired()) {
            this.refreshToken(tokenFile);
        }
        if (this.token) {
            opts.headers!['Authorization'] = `Bearer ${this.token}`;
        }
    }

    private refreshToken(filePath: string): void {
        // TODO make this async?
        // Like client-go, surrounding whitespace such as the trailing newline most
        // token files end with is not part of the token.
        this.token = fs.readFileSync(filePath).toString('utf-8').trim();
        this.tokenFile = filePath;
        this.lastRead = new Date();
    }

    private isTokenExpired(): boolean {
        if (this.lastRead === null) {
            return true;
        }
        const now = new Date();
        const delta = (now.getTime() - this.lastRead.getTime()) / 1000;
        // For now just refresh every 60 seconds. This is imperfect since the token
        // could be out of date for this time, but it is unlikely and it's also what
        // the client-go library does.
        // TODO: Use file notifications instead?
        return delta > 60;
    }
}
