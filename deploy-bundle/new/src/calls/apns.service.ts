import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as http2 from 'http2';
import { appleJwt } from '../common/apple-jwt';

export interface ApnsResult {
    status: number;
    /** Apple's reason for a failure, e.g. BadDeviceToken or Unregistered. */
    reason?: string;
}

/**
 * Sends pushes through Apple's APNs HTTP/2 API with a token-based (.p8) key.
 *
 * Needs a key with the "Apple Push Notifications service" capability: APNS_KEY_ID and
 * APNS_PRIVATE_KEY, or APPLE_KEY_ID and APPLE_PRIVATE_KEY when one key has both APNs and
 * Sign in with Apple. Team: APNS_TEAM_ID or APPLE_TEAM_ID.
 */
@Injectable()
export class ApnsService {
    private readonly logger = new Logger(ApnsService.name);
    private providerToken: { value: string; issuedAt: number } | null = null;
    private sessions = new Map<string, http2.ClientHttp2Session>();

    /** Sends one request to APNs. Replaceable in tests. */
    request: (host: string, headers: Record<string, string>, body: string) => Promise<ApnsResult> =
        (host, headers, body) => this.http2Request(host, headers, body);

    constructor(private readonly config: ConfigService) { }

    get isConfigured(): boolean {
        return !!(this.keyId && this.privateKey && this.teamId);
    }

    get bundleId(): string {
        return this.config.get<string>('APNS_BUNDLE_ID') || 'com.dranzo.clariva';
    }

    async sendVoip(token: string, environment: string, payload: Record<string, any>, expiresInSeconds: number): Promise<ApnsResult> {
        const host = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
        return this.request(host, {
            ':method': 'POST',
            ':path': `/3/device/${token}`,
            authorization: `bearer ${this.token()}`,
            'apns-push-type': 'voip',
            'apns-topic': `${this.bundleId}.voip`,
            'apns-priority': '10',
            'apns-expiration': String(Math.floor(Date.now() / 1000) + expiresInSeconds),
        }, JSON.stringify(payload));
    }

    private get keyId() { return this.config.get<string>('APNS_KEY_ID') || this.config.get<string>('APPLE_KEY_ID'); }
    private get privateKey() { return this.config.get<string>('APNS_PRIVATE_KEY') || this.config.get<string>('APPLE_PRIVATE_KEY'); }
    private get teamId() { return this.config.get<string>('APNS_TEAM_ID') || this.config.get<string>('APPLE_TEAM_ID'); }

    /** APNs wants a provider token between 20 and 60 minutes old at most; renew every 40. */
    private token(): string {
        const now = Math.floor(Date.now() / 1000);
        if (!this.providerToken || now - this.providerToken.issuedAt > 40 * 60) {
            this.providerToken = { value: appleJwt(this.keyId, this.privateKey, { iss: this.teamId, iat: now }), issuedAt: now };
        }
        return this.providerToken.value;
    }

    private http2Request(host: string, headers: Record<string, string>, body: string): Promise<ApnsResult> {
        return new Promise((resolve) => {
            let session = this.sessions.get(host);
            if (!session || session.closed || session.destroyed) {
                session = http2.connect(host);
                session.on('error', (error) => this.logger.warn(`APNs connection error: ${error.message}`));
                const opened = session;
                // After a GOAWAY the old session closes after a new one is already in the map.
                session.on('close', () => {
                    if (this.sessions.get(host) === opened) this.sessions.delete(host);
                });
                this.sessions.set(host, session);
            }
            let settled = false;
            const finish = (result: ApnsResult) => {
                if (!settled) {
                    settled = true;
                    resolve(result);
                }
            };
            let request: http2.ClientHttp2Stream;
            try {
                request = session.request(headers);
            } catch (error) {
                finish({ status: 0, reason: error.message });
                return;
            }
            request.setTimeout(10000, () => {
                request.close(http2.constants.NGHTTP2_CANCEL);
                finish({ status: 0, reason: 'timed out' });
            });
            let status = 0;
            let text = '';
            request.on('response', (responseHeaders) => (status = Number(responseHeaders[':status'])));
            request.setEncoding('utf8');
            request.on('data', (chunk) => (text += chunk));
            request.on('end', () => {
                let reason: string | undefined;
                try { reason = text ? JSON.parse(text).reason : undefined; } catch { reason = text; }
                finish({ status, reason });
            });
            request.on('error', (error) => finish({ status: 0, reason: error.message }));
            // A stream closed without an 'end' (e.g. reset) must not leave the ring waiting forever.
            request.on('close', () => finish({ status, reason: status ? undefined : 'stream closed' }));
            request.end(body);
        });
    }
}
