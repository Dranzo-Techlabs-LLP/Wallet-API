import { sign } from 'crypto';

/**
 * A short-lived ES256 JWT signed with an Apple .p8 key: Apple's client secret for Sign in
 * with Apple, and the provider token for APNs.
 */
export function appleJwt(keyId: string, privateKey: string, claims: Record<string, any>): string {
    const unsigned = [{ alg: 'ES256', kid: keyId }, claims]
        .map((part) => base64Url(Buffer.from(JSON.stringify(part))))
        .join('.');
    // .env files usually hold the key on one line, with \n for its line breaks.
    const key = privateKey.replace(/\\n/g, '\n');
    return `${unsigned}.${base64Url(sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' } as any))}`;
}

function base64Url(value: Buffer): string {
    return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
