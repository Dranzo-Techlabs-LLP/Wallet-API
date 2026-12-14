import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as https from 'https';
import { appleJwt } from '../common/apple-jwt';

/**
 * Revokes a user's Sign in with Apple authorisation when they delete their account, which
 * Apple requires of apps that offer it. The device sends the one-time authorisation code it
 * gets when the user re-authorises to delete.
 *
 * Needs a Sign in with Apple key: APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY (the .p8
 * file's contents). Without them the account is still deleted and only this step is skipped.
 */
@Injectable()
export class AppleTokenRevoker {
    private readonly logger = new Logger(AppleTokenRevoker.name);

    /** POSTs a form to Apple. Replaceable in tests. */
    post: (path: string, form: Record<string, string>) => Promise<{ status: number; body: any }> = postForm;

    constructor(private readonly config: ConfigService) { }

    get isConfigured(): boolean {
        return !!(this.config.get('APPLE_TEAM_ID') && this.config.get('APPLE_KEY_ID') && this.config.get('APPLE_PRIVATE_KEY'));
    }

    /** Best effort: never throws, so it can't block an account deletion. */
    async revoke(authorizationCode: string): Promise<boolean> {
        if (!this.isConfigured) {
            this.logger.warn('Apple sign-in not revoked: APPLE_TEAM_ID, APPLE_KEY_ID or APPLE_PRIVATE_KEY is not set');
            return false;
        }
        try {
            const client = { client_id: this.clientId, client_secret: this.clientSecret() };
            const exchanged = await this.post('/auth/token', { ...client, code: authorizationCode, grant_type: 'authorization_code' });
            const refreshToken = exchanged.body?.refresh_token;
            if (!refreshToken) throw new Error(`code exchange failed: HTTP ${exchanged.status} ${exchanged.body?.error || ''}`);

            const revoked = await this.post('/auth/revoke', { ...client, token: refreshToken, token_type_hint: 'refresh_token' });
            if (revoked.status !== 200) throw new Error(`revocation failed: HTTP ${revoked.status} ${revoked.body?.error || ''}`);
            return true;
        } catch (error) {
            this.logger.error(`Apple sign-in not revoked: ${error.message}`);
            return false;
        }
    }

    private get clientId(): string {
        return (this.config.get<string>('APPLE_CLIENT_IDS') || 'com.dranzo.clariva').split(',')[0].trim();
    }

    /** The short-lived ES256 JWT Apple takes in place of a client secret. */
    private clientSecret(): string {
        const now = Math.floor(Date.now() / 1000);
        return appleJwt(this.config.get<string>('APPLE_KEY_ID'), this.config.get<string>('APPLE_PRIVATE_KEY'), {
            iss: this.config.get<string>('APPLE_TEAM_ID'), iat: now, exp: now + 300, aud: 'https://appleid.apple.com', sub: this.clientId,
        });
    }
}

function postForm(path: string, form: Record<string, string>): Promise<{ status: number; body: any }> {
    const data = new URLSearchParams(form).toString();
    return new Promise((resolve, reject) => {
        const request = https.request(`https://appleid.apple.com${path}`, {
            method: 'POST',
            timeout: 5000,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) },
        }, (response) => {
            let text = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => (text += chunk));
            response.on('end', () => {
                let body: any = null;
                try { body = JSON.parse(text); } catch { /* revoke answers with an empty body */ }
                resolve({ status: response.statusCode, body });
            });
        });
        request.on('timeout', () => request.destroy(new Error('timed out')));
        request.on('error', reject);
        request.end(data);
    });
}
