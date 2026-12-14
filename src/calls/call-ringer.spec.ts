import { generateKeyPairSync, verify } from 'crypto';
import { CallRinger, RING_SECONDS } from './call-ringer.service';
import { ApnsService } from './apns.service';

describe('CallRinger', () => {
    const ROOM = '!dm:clarivahub.com';
    const CALLER = '@client:clarivahub.com';
    const EXPERT = '@expert:clarivahub.com';
    let rows: any[];
    let tokens: any;
    let apns: any;
    let matrix: any;
    let ringer: CallRinger;

    beforeEach(() => {
        rows = [
            { token: 'aa11', matrixUserId: EXPERT, environment: 'production' },
            { token: 'bb22', matrixUserId: EXPERT, environment: 'sandbox' },
            { token: 'cc33', matrixUserId: CALLER, environment: 'production' },
        ];
        tokens = {
            find: jest.fn(async ({ where }) => rows.filter((row) => row.matrixUserId === where.matrixUserId)),
            delete: jest.fn(async ({ token }) => { rows = rows.filter((row) => !token._value.includes(row.token)); }),
            save: jest.fn(),
        };
        apns = { isConfigured: true, sendVoip: jest.fn(async () => ({ status: 200 })) };
        matrix = { joinedMembers: jest.fn(async () => [CALLER, EXPERT]), displayName: jest.fn(async () => 'Ann Client') };
        ringer = new CallRinger(tokens, apns, matrix);
    });

    it("rings every iPhone of the other person, never the caller's", async () => {
        expect(await ringer.ring(ROOM, CALLER, true)).toBe(2);

        const calls = apns.sendVoip.mock.calls;
        expect(calls.map(([token, environment]) => [token, environment])).toEqual([['aa11', 'production'], ['bb22', 'sandbox']]);
        const [, , payload, lifetime] = calls[0];
        expect(payload).toMatchObject({ roomID: ROOM, roomDisplayName: 'Ann Client', callerID: CALLER, isVideo: true });
        expect(payload.expirationDate).toBeGreaterThan(Date.now());
        expect(lifetime).toBe(RING_SECONDS);
    });

    it.each([
        ['a group room', [CALLER, EXPERT, '@third:clarivahub.com']],
        ['a room the caller is not in', ['@a:clarivahub.com', EXPERT]],
        ['an unknown room', null],
    ])('rings nobody for %s', async (_, members) => {
        matrix.joinedMembers.mockResolvedValueOnce(members);
        expect(await ringer.ring(ROOM, CALLER, false)).toBe(0);
        expect(apns.sendVoip).not.toHaveBeenCalled();
    });

    it('rings nobody until the APNs key is configured', async () => {
        apns.isConfigured = false;
        expect(await ringer.ring(ROOM, CALLER, false)).toBe(0);
        expect(matrix.joinedMembers).not.toHaveBeenCalled();
    });

    it('forgets devices Apple says are gone, and keeps the rest', async () => {
        apns.sendVoip.mockImplementation(async (token) => (token === 'aa11' ? { status: 410, reason: 'Unregistered' } : { status: 500, reason: 'InternalServerError' }));
        expect(await ringer.ring(ROOM, CALLER, false)).toBe(0);
        expect(rows.map((row) => row.token)).toEqual(['bb22', 'cc33']);
    });

    it('never throws, so a failed ring cannot fail the call', async () => {
        matrix.joinedMembers.mockRejectedValueOnce(new Error('homeserver down'));
        await expect(ringer.ring(ROOM, CALLER, false)).resolves.toBe(0);
    });
});

describe('ApnsService', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).trim().replace(/\n/g, '\\n');
    const make = (env: any) => new ApnsService({ get: (name: string) => env[name] } as any);

    it('sends a VoIP push to the right host with a signed provider token', async () => {
        const apns = make({ APPLE_TEAM_ID: 'TEAM', APPLE_KEY_ID: 'KEY', APPLE_PRIVATE_KEY: pem });
        apns.request = jest.fn(async () => ({ status: 200 }));

        await apns.sendVoip('ab12', 'sandbox', { roomID: '!r' }, 45);
        await apns.sendVoip('ab12', 'production', { roomID: '!r' }, 45);

        const [[sandboxHost, headers, body], [productionHost]] = (apns.request as jest.Mock).mock.calls;
        expect([sandboxHost, productionHost]).toEqual(['https://api.sandbox.push.apple.com', 'https://api.push.apple.com']);
        expect(headers).toMatchObject({ ':path': '/3/device/ab12', 'apns-push-type': 'voip', 'apns-topic': 'com.dranzo.clariva.voip', 'apns-priority': '10' });
        expect(JSON.parse(body)).toEqual({ roomID: '!r' });
        const [header, claims, signature] = headers.authorization.replace('bearer ', '').split('.');
        expect(JSON.parse(Buffer.from(header, 'base64').toString())).toEqual({ alg: 'ES256', kid: 'KEY' });
        expect(JSON.parse(Buffer.from(claims, 'base64').toString())).toMatchObject({ iss: 'TEAM' });
        expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' } as any, Buffer.from(signature, 'base64'))).toBe(true);
    });

    it('prefers a dedicated APNs key and needs all three values', () => {
        expect(make({ APPLE_TEAM_ID: 'T', APPLE_KEY_ID: 'K' }).isConfigured).toBe(false);
        expect(make({ APPLE_TEAM_ID: 'T', APNS_KEY_ID: 'K', APNS_PRIVATE_KEY: pem }).isConfigured).toBe(true);
    });
});
