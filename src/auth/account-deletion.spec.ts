import { generateKeyPairSync, verify } from 'crypto';
import { Connection, createConnection, getMetadataArgsStorage } from 'typeorm';
import { User } from '../users/user.entity';
import { Expert } from '../experts/expert.entity';
import { BankDetail } from '../experts/bank-detail.entity';
import { CallIntent } from '../calls/call-intent.entity';
import { PasswordReset } from './password-reset.entity';
import { VoipToken } from '../calls/voip-token.entity';
import { AccountEraser } from './account-eraser.service';
import { AppleTokenRevoker } from './apple-token-revoker';

// SQLite has no json, enum or timestamp column types (see refund-session.spec.ts).
for (const column of getMetadataArgsStorage().columns) {
    if (column.options.type === 'json') column.options.type = 'simple-json';
    if (column.options.type === 'enum') column.options.type = 'simple-enum';
}

describe('AccountEraser', () => {
    const ANN = '@ann:clarivahub.com';
    const BOB = '@bob:clarivahub.com';
    let connection: Connection;
    let eraser: AccountEraser;

    async function makeConsultant(id: string, email: string) {
        const user = await connection.getRepository(User).save({
            name: id, email, username: id, passwordHash: 'x', Webuddy_name: id, matrixUserId: id, isConsultant: 1,
        } as any);
        const expert = await connection.getRepository(Expert).save({ expertId: id, bankAccountDetails: { upi: 'x@upi' }, currentWalletBalance: 0 });
        await connection.getRepository(BankDetail).save({
            expertId: expert.id, bankName: 'Bank', accountNumber: '123456789012', ifscCode: 'HDFC0000001', accountHolderName: id,
        });
        await connection.getRepository(CallIntent).save({ roomId: `!${id}`, callType: 'voice', callerId: id });
        await connection.getRepository(PasswordReset).save({ email, codeHash: 'h', expiresAt: new Date() });
        await connection.getRepository(VoipToken).save({ token: `token-${email}`, matrixUserId: id, environment: 'production' });
        return user as any as User;
    }

    beforeEach(async () => {
        connection = await createConnection({
            type: 'sqlite', database: ':memory:', synchronize: true, name: `erase-${Math.random()}`,
            entities: [User, Expert, BankDetail, CallIntent, PasswordReset, VoipToken],
        });
        eraser = new AccountEraser(connection);
    });

    afterEach(() => connection?.close());

    it("deletes the account's personal data and bank details, and nobody else's", async () => {
        const ann = await makeConsultant(ANN, 'ann@example.com');
        await makeConsultant(BOB, 'bob@example.com');

        await eraser.erase(ann);

        expect((await connection.getRepository(User).find()).map((u) => u.matrixUserId)).toEqual([BOB]);
        expect((await connection.getRepository(BankDetail).find()).map((b) => b.accountHolderName)).toEqual([BOB]);
        expect((await connection.getRepository(CallIntent).find()).map((c) => c.callerId)).toEqual([BOB]);
        expect((await connection.getRepository(PasswordReset).find()).map((p) => p.email)).toEqual(['bob@example.com']);
        expect((await connection.getRepository(VoipToken).find()).map((t) => t.matrixUserId)).toEqual([BOB]);
        expect((await connection.getRepository(Expert).findOne({ expertId: ANN })).bankAccountDetails).toEqual({});
    });

    it('deletes a client account that never had bank details', async () => {
        const user: any = await connection.getRepository(User).save({ email: 'c@example.com', matrixUserId: '@c:clarivahub.com', isConsultant: 0 } as any);
        await eraser.erase(user);
        expect(await connection.getRepository(User).count()).toBe(0);
    });

    it('strips the personal data when a ledger row still references the user', async () => {
        const ann = await makeConsultant(ANN, 'ann@example.com');
        await connection.query('CREATE TABLE ledger (user_id VARCHAR REFERENCES users(id))');
        await connection.query('INSERT INTO ledger VALUES (?)', [ann.id]);

        await eraser.erase(ann);

        const row: any = await connection.getRepository(User).findOne(ann.id);
        expect(row).toMatchObject({ name: null, email: null, username: null, passwordHash: null, Webuddy_name: null, matrixUserId: null });
    });
});

describe('AppleTokenRevoker', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string).trim().replace(/\n/g, '\\n');
    const env: any = { APPLE_TEAM_ID: 'TEAM', APPLE_KEY_ID: 'KEY', APPLE_PRIVATE_KEY: pem };
    const make = (values: any) => new AppleTokenRevoker({ get: (name: string) => values[name] } as any);
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64').toString());

    it('exchanges the code and revokes the token, signing with the key', async () => {
        const revoker = make(env);
        revoker.post = jest.fn(async (path) => (path === '/auth/token' ? { status: 200, body: { refresh_token: 'r1' } } : { status: 200, body: null }));

        expect(await revoker.revoke('code-1')).toBe(true);

        const [[tokenPath, exchange], [revokePath, revocation]] = (revoker.post as jest.Mock).mock.calls;
        expect([tokenPath, revokePath]).toEqual(['/auth/token', '/auth/revoke']);
        expect(exchange).toMatchObject({ client_id: 'com.dranzo.clariva', code: 'code-1', grant_type: 'authorization_code' });
        expect(revocation).toMatchObject({ token: 'r1', token_type_hint: 'refresh_token' });
        const [header, payload, signature] = exchange.client_secret.split('.');
        expect(decode(header)).toEqual({ alg: 'ES256', kid: 'KEY' });
        expect(decode(payload)).toMatchObject({ iss: 'TEAM', sub: 'com.dranzo.clariva', aud: 'https://appleid.apple.com' });
        expect(verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' } as any, Buffer.from(signature, 'base64'))).toBe(true);
    });

    it.each([
        ['the key is not configured', {}, { status: 200, body: {} }],
        ['Apple rejects the code', env, { status: 400, body: { error: 'invalid_grant' } }],
    ])('reports failure without throwing when %s', async (_, values, response) => {
        const revoker = make(values);
        revoker.post = jest.fn(async () => response as any);
        expect(await revoker.revoke('code-1')).toBe(false);
    });
});
