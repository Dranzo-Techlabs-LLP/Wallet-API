import {
    Injectable,
    Logger,
    ConflictException,
    UnauthorizedException,
    InternalServerErrorException,
    BadRequestException,
    OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomInt, createHmac, scrypt, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { User } from '../users/user.entity';
import { PasswordReset } from './password-reset.entity';
import { MatrixService, MatrixSession, isMatrixUsernameTaken } from '../matrix/matrix.service';
import { RegisterDto, USERNAME_PATTERN as USERNAME_RE } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { GoogleLoginDto } from './dto/google-login.dto';
import { DeactivateAccountDto } from './dto/deactivate-account.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { MailService } from './mail.service';
import { GoogleTokenVerifier } from './google-token-verifier';
import { AppleTokenVerifier } from './apple-token-verifier';
import { AppleTokenRevoker } from './apple-token-revoker';
import { AccountEraser } from './account-eraser.service';
import { AppleLoginDto } from './dto/apple-login.dto';

const scryptAsync: any = promisify(scrypt);

// scrypt cost parameters. 128 * N * r = 16 MB of memory per hash.
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

/** How many derived-handle candidates to try before falling back to the UUID. */
const USERNAME_ALLOCATION_ATTEMPTS = 50;

export interface PublicUser {
    id: string;
    email: string;
    username: string;
    name: string;
    matrixUserId: string;
    isConsultant: number;
    /** True when this account has no Clariva password (Google-only sign-in). */
    isGoogleAccount: boolean;
}

export interface AuthResult {
    token: string;
    user: PublicUser;
}

/**
 * Returned instead of an AuthResult when a brand-new Google user has not yet
 * chosen a role. No account is created; the client asks and re-submits.
 */
export interface GoogleRoleRequired {
    needsRole: true;
    email: string;
    name: string | null;
    /**
     * True when a Clariva row already exists and only its role is missing, so
     * the client can word the prompt as finishing setup rather than signing up.
     */
    isExisting: boolean;
}

/**
 * Clariva sign-up/sign-in: email + password, no phone, no OTP.
 *
 * The Clariva password proves who the user is to Wallet-API. It is NOT the
 * Matrix password - that one is machine-generated, used once, never stored and
 * never sent to the device. The two are deliberately unrelated so that
 * compromising one does not yield the other.
 */
@Injectable()
export class AuthService implements OnApplicationBootstrap {
    private readonly logger = new Logger(AuthService.name);

    // Password-reset code policy.
    private static readonly RESET_CODE_TTL_MS = 15 * 60 * 1000; // 15 minutes
    private static readonly RESET_MAX_ATTEMPTS = 5;

    // Server-side secret ("pepper") that keys the reset-code HMAC. Never stored in
    // the DB, so a leak of password_resets alone cannot brute-force the low-entropy
    // 6-digit codes offline. Falls back to JWT_SECRET (always set) so no new env is
    // required for it to be non-empty.
    private readonly resetCodePepper: string;

    // Compared against when the email is unknown, so a wrong-email and a
    // wrong-password request take the same amount of work. Without this, the
    // early return on "no such user" is a trivial account-enumeration oracle.
    private readonly dummyHash: Promise<string>;

    constructor(
        @InjectRepository(User)
        private readonly usersRepository: any,
        @InjectRepository(PasswordReset)
        private readonly passwordResetRepository: Repository<PasswordReset>,
        private readonly jwtService: JwtService,
        private readonly matrixService: MatrixService,
        private readonly googleTokenVerifier: GoogleTokenVerifier,
        private readonly mailService: MailService,
        private readonly config: ConfigService,
        private readonly appleTokenVerifier: AppleTokenVerifier,
        private readonly appleTokenRevoker: AppleTokenRevoker,
        private readonly accountEraser: AccountEraser,
    ) {
        this.resetCodePepper =
            this.config.get<string>('PASSWORD_RESET_SECRET') ||
            this.config.get<string>('JWT_SECRET') ||
            this.config.get<string>('MATRIX_REGISTRATION_SHARED_SECRET') ||
            '';
        this.dummyHash = this.hashPassword('clariva-timing-equalisation-placeholder');
    }

    /**
     * `synchronize: false` is set on the TypeORM connection, so a newly-added
     * entity does not create its table on its own. Create password_resets if it
     * is missing. Idempotent — a no-op once the table exists.
     */
    async onApplicationBootstrap() {
        try {
            await this.usersRepository.manager.query(
                `CREATE TABLE IF NOT EXISTS password_resets (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    email VARCHAR(255) NOT NULL,
                    codeHash VARCHAR(128) NOT NULL,
                    expiresAt DATETIME NOT NULL,
                    attempts INT NOT NULL DEFAULT 0,
                    consumed TINYINT NOT NULL DEFAULT 0,
                    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_password_resets_email (email)
                )`,
            );
        } catch (err) {
            this.logger.error(
                'Failed to ensure the password_resets table exists; forgot-password ' +
                'will not work until this is fixed. See src/auth/password-reset.entity.ts ' +
                'for the schema.',
                err?.stack ?? err,
            );
        }
    }

    normalizeEmail(email: string): string {
        return (email || '').trim().toLowerCase();
    }

    async hashPassword(password: string): Promise<string> {
        const salt = randomBytes(16);
        const derived: Buffer = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
            N: SCRYPT_N,
            r: SCRYPT_R,
            p: SCRYPT_P,
        });
        return [
            'scrypt',
            SCRYPT_N,
            SCRYPT_R,
            SCRYPT_P,
            salt.toString('base64'),
            derived.toString('base64'),
        ].join('$');
    }

    async verifyPassword(password: string, stored: string): Promise<boolean> {
        if (!stored) return false;
        const parts = stored.split('$');
        if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

        const [, n, r, p, saltB64, hashB64] = parts;
        const salt = Buffer.from(saltB64, 'base64');
        const expected = Buffer.from(hashB64, 'base64');

        let derived: Buffer;
        try {
            derived = await scryptAsync(password, salt, expected.length, {
                N: Number(n),
                r: Number(r),
                p: Number(p),
            });
        } catch (e) {
            return false;
        }
        return derived.length === expected.length && timingSafeEqual(derived, expected);
    }

    async register(dto: RegisterDto): Promise<AuthResult> {
        const email = this.normalizeEmail(dto.email);
        // Validates the shape and rejects UUID-lookalikes before we touch the DB.
        const username = this.matrixService.normalizeUsername(dto.username);

        const existing = await this.usersRepository.findOne({ where: { email } });
        if (existing) {
            throw new ConflictException('An account with that email already exists');
        }

        const usernameTaken = await this.usersRepository.findOne({ where: { username } });
        if (usernameTaken) {
            throw new ConflictException(`The username "${username}" is already taken. Please choose another.`);
        }

        const passwordHash = await this.hashPassword(dto.password);

        const entity = this.usersRepository.create({
            email,
            username,
            passwordHash,
            name: dto.name,
            isConsultant: dto.isConsultant ?? 0,
        });

        let saved: User;
        try {
            saved = await this.usersRepository.save(entity);
        } catch (e) {
            // The unique indexes are the real authority; concurrent signups race here.
            if (e?.code === 'ER_DUP_ENTRY') {
                const msg = String(e?.sqlMessage || '');
                if (msg.includes('username')) {
                    throw new ConflictException(`The username "${username}" is already taken. Please choose another.`);
                }
                throw new ConflictException('An account with that email already exists');
            }
            throw e;
        }

        // Matrix registration is the final arbiter of the handle: if the localpart
        // is taken on the homeserver this throws 409 and the client re-prompts.
        // Done BEFORE returning so the user is never handed an account whose
        // Matrix ID silently failed to match the username they picked.
        try {
            await this.provisionMatrix(saved);
        } catch (e) {
            // Roll the row back so the username is not reserved by a half-made
            // account the user cannot sign in to.
            await this.usersRepository.delete({ id: saved.id }).catch(() => undefined);
            throw e;
        }

        return { token: await this.issueToken(saved), user: this.toPublicUser(saved) };
    }

    /**
     * Sign in (or sign up) with Google.
     *
     * The device sends a Google ID token, which is verified server-side. Accounts
     * are matched on the VERIFIED email, so a user who signed up with email and
     * password can also sign in with Google, and vice versa.
     */
    async loginWithGoogle(dto: GoogleLoginDto): Promise<AuthResult | GoogleRoleRequired> {
        const identity = await this.googleTokenVerifier.verify(dto.idToken);
        return this.loginWithVerifiedIdentity(
            { email: identity.email, name: identity.name, googleSub: identity.sub },
            dto,
        );
    }

    /**
     * Sign in (or sign up) with Apple. Identical to Google sign-in: the identity
     * token is verified server-side and accounts are matched on the VERIFIED
     * email, so the same person can use email/password, Google or Apple. Apple
     * gives the name to the device only once, so the client passes it on.
     */
    async loginWithApple(dto: AppleLoginDto): Promise<AuthResult | GoogleRoleRequired> {
        const identity = await this.appleTokenVerifier.verify(dto.identityToken);
        return this.loginWithVerifiedIdentity(
            { email: identity.email, name: dto.name?.trim() || undefined },
            dto,
        );
    }

    /**
     * The shared part of Google and Apple sign-in, run only after the provider's
     * token was verified. `googleSub` is recorded for Google identities only.
     */
    private async loginWithVerifiedIdentity(
        identity: { email: string; name?: string; googleSub?: string },
        dto: { isConsultant?: number; mode?: 'signin' | 'signup' },
    ): Promise<AuthResult | GoogleRoleRequired> {
        const email = this.normalizeEmail(identity.email);

        let user: User = await this.usersRepository.findOne({ where: { email } });

        // Tapped "Sign up with Google" but the account already exists. Say so
        // plainly instead of silently signing them in, so the user learns which
        // of the two buttons is theirs. Only the sign-up screen sends this mode;
        // the sign-in screen (and re-auth) omit it and fall through.
        if (dto.mode === 'signup' && user) {
            throw new ConflictException(
                'An account with this email already exists. Please sign in instead.',
            );
        }

        // Whose role is still unknown? A brand-new account always; an existing
        // row only if it was created out-of-band and never got a value. Rows
        // written by register()/this method always hold 0 or 1, so a returning
        // user is never re-asked - which is exactly the requirement.
        //
        // `== null` on purpose: it catches BOTH undefined and an explicit JSON
        // null. class-validator's @IsOptional() lets a literal null through
        // untouched, so a strict `=== undefined` check would fall through and
        // silently create a normal-client account with no role prompt - the
        // exact outcome this gate exists to prevent.
        const roleUnknown = user ? user.isConsultant == null : true;
        if (roleUnknown && dto.isConsultant == null) {
            // Do NOT create the account yet. The client asks, then re-posts with
            // isConsultant. Creating it here would silently make every Google
            // user a normal client with no way to opt in at sign-up.
            return {
                needsRole: true,
                email,
                name: identity.name ?? null,
                isExisting: Boolean(user),
            };
        }

        if (user) {
            // Record the Google link on first use, but never overwrite an existing
            // different subject - that would silently re-point an account.
            if (identity.googleSub && !user.googleId) {
                await this.usersRepository.update({ id: user.id }, { googleId: identity.googleSub });
                user.googleId = identity.googleSub;
            }
            // Backfill a role that was never set. Deliberately only when it is
            // currently unset: a Google sign-in must never silently flip the role
            // of an account that already has one.
            if (user.isConsultant == null && dto.isConsultant != null) {
                await this.usersRepository.update({ id: user.id }, { isConsultant: dto.isConsultant });
                user.isConsultant = dto.isConsultant;
            }
        } else {
            // New Google account. Populate exactly the same columns an email
            // sign-up would, so both paths produce identical rows apart from
            // passwordHash (null here) and googleId (set here).
            const seed = this.usernameSeedFromEmail(email);
            const allocated = await this.allocateUsernameFromSeed(seed);

            const entity = this.usersRepository.create({
                email,
                googleId: identity.googleSub ?? null,
                username: allocated?.username ?? null,
                name: identity.name || email.split('@')[0],
                passwordHash: null,
                isConsultant: dto.isConsultant ?? 0,
            });

            let isNew = true;
            try {
                user = await this.usersRepository.save(entity);
            } catch (e) {
                // Two concurrent Google sign-ins for a new email race here.
                if (e?.code === 'ER_DUP_ENTRY') {
                    user = await this.usersRepository.findOne({ where: { email } });
                    if (!user) throw e;
                    isNew = false;
                } else {
                    throw e;
                }
            }

            if (isNew) {
                // Propagate failures for a brand-new account, exactly as email
                // sign-up does: better to surface the error and roll back than to
                // hand back an account with no Matrix identity. The handle here
                // was DERIVED, so a homeserver clash advances to the next
                // candidate rather than failing with "choose another".
                try {
                    await this.provisionMatrixForDerivedUsername(user, seed, allocated?.attempt ?? 0);
                } catch (e) {
                    await this.usersRepository.delete({ id: user.id }).catch(() => undefined);
                    throw e;
                }
            }
        }

        // Existing account that never got provisioned (or a race above): heal it
        // without failing the sign-in.
        if (!user.matrixUserId) {
            await this.provisionMatrixQuietly(user);
        }

        return { token: await this.issueToken(user), user: this.toPublicUser(user) };
    }

    /**
     * Permanently delete an account and its personal data (see AccountEraser for what is kept).
     *
     * Re-authentication is REQUIRED and is the only authorisation: the caller
     * proves ownership with the Clariva password, or - for Google accounts,
     * which have no password - a fresh Google ID token whose verified email
     * matches the account. A JWT alone is not accepted for something this
     * destructive, and the app does not persist one across restarts anyway.
     */
    async deactivateAccount(dto: DeactivateAccountDto): Promise<{ deactivated: true }> {
        const user: User = await this.usersRepository.findOne({
            where: { matrixUserId: dto.matrixUserId },
        });
        // Same response whether the account is missing or the proof is wrong, so
        // this cannot be used to enumerate accounts.
        const invalid = () => new UnauthorizedException('Could not verify your identity');

        if (!user) {
            // Still burn time so a missing account is not distinguishable by timing.
            await this.verifyPassword(dto.password || '', await this.dummyHash);
            throw invalid();
        }

        const isGoogleAccount = !user.passwordHash;
        if (isGoogleAccount) {
            // Missing token is the SAME failure shape as a bad one (invalid() 401),
            // never a distinct 400 - otherwise an unauthenticated caller could tell
            // "this is a Google account" apart from "no such account" and enumerate
            // accounts in bulk. The app always sends the token (it learned the
            // account type from getReauthMethod), so this path is only hit by misuse.
            // Accounts without a password signed up with Google or Apple; either
            // provider's fresh token proves ownership if its verified email matches.
            if (!dto.googleIdToken && !dto.appleIdToken) {
                throw invalid();
            }
            let identity: { email: string };
            try {
                identity = dto.appleIdToken
                    ? await this.appleTokenVerifier.verify(dto.appleIdToken)
                    : await this.googleTokenVerifier.verify(dto.googleIdToken);
            } catch {
                throw invalid();
            }
            if (this.normalizeEmail(identity.email) !== this.normalizeEmail(user.email)) {
                throw invalid();
            }
        } else {
            const ok = await this.verifyPassword(dto.password || '', user.passwordHash);
            if (!ok) throw invalid();
        }

        if (user.matrixUserId && this.matrixService.isEnabled) {
            await this.matrixService.deactivateAccount(user.matrixUserId, dto.eraseData ?? false);
        }

        await this.accountEraser.erase(user);
        if (dto.appleAuthorizationCode) {
            await this.appleTokenRevoker.revoke(dto.appleAuthorizationCode);
        }
        this.logger.log(`Deleted Clariva account ${user.id} (${user.matrixUserId})`);
        return { deactivated: true };
    }

    /**
     * How must this account re-authenticate to deactivate? Lets the client show a
     * password field or a "Re-authorise with Google" button. Returns nothing
     * identifying beyond that, and reports Google for unknown IDs so the endpoint
     * cannot be used to probe which accounts exist.
     */
    async getReauthMethod(matrixUserId: string): Promise<{ isGoogleAccount: boolean }> {
        const user: User = await this.usersRepository.findOne({ where: { matrixUserId } });
        return { isGoogleAccount: !user || !user.passwordHash };
    }

    /**
     * Provision the Matrix account keyed on the immutable UUID. A failure must
     * never lose the signup - matrixSessionForUserId() creates it on demand.
     */
    /**
     * Provision and PROPAGATE failures. Used by email sign-up, where a clashing
     * username must reach the client so it can ask the user for another.
     */
    private async provisionMatrix(user: User): Promise<void> {
        if (!this.matrixService.isEnabled) return;
        const session = await this.matrixService.provisionForUser(user.id, null, user.name, user.username);
        const patch: Partial<User> = { matrixUserId: session.userId };
        if (!user.Webuddy_name) {
            patch.Webuddy_name = session.userId;
        }
        await this.usersRepository.update({ id: user.id }, patch);
        user.matrixUserId = session.userId;
        if (patch.Webuddy_name) user.Webuddy_name = patch.Webuddy_name;
    }

    private async provisionMatrixQuietly(user: User): Promise<void> {
        if (!this.matrixService.isEnabled) return;
        try {
            const session = await this.matrixService.provisionForUser(user.id, null, user.name, user.username);

            // Webuddy_name is also set to the Matrix ID on purpose. Every existing
            // wallet call addresses users as `webuddyName ?: matrixUserId`
            // (balances, holds, refunds, payouts), so this keeps the whole wallet
            // stack working unchanged, and makes the app's post-login
            // ensureWalletUserExists() a no-op instead of creating a second row.
            const patch: Partial<User> = { matrixUserId: session.userId };
            if (!user.Webuddy_name) {
                patch.Webuddy_name = session.userId;
            }

            await this.usersRepository.update({ id: user.id }, patch);
            user.matrixUserId = session.userId;
            if (patch.Webuddy_name) user.Webuddy_name = patch.Webuddy_name;
        } catch (error) {
            this.logger.error(`Matrix provisioning failed for ${user.id}: ${error.message}`);
        }
    }

    async login(dto: LoginDto): Promise<AuthResult> {
        // `identifier` is the current field; `email` is the same value under the
        // name older app builds send.
        const raw = this.normalizeEmail(dto.identifier ?? dto.email ?? '');

        // An '@' can only appear in an email - the username charset excludes it
        // (USERNAME_PATTERN), so this cannot be ambiguous, and a username can
        // never be typed to match some other account's email address.
        const user: User = raw.includes('@')
            ? await this.usersRepository.findOne({ where: { email: raw } })
            : await this.usersRepository.findOne({ where: { username: raw } });

        // Always run a verification so timing does not reveal whether the
        // account exists, and always fail with the same message.
        const ok = user
            ? await this.verifyPassword(dto.password, user.passwordHash)
            : await this.verifyPassword(dto.password, await this.dummyHash);

        if (!user || !ok) {
            throw new UnauthorizedException('Invalid email/username or password');
        }

        return { token: await this.issueToken(user), user: this.toPublicUser(user) };
    }

    /**
     * Issue a Matrix session for an already-authenticated user. The caller's
     * identity comes from the verified JWT, never from a path parameter.
     */
    async matrixSessionForUserId(userId: string): Promise<MatrixSession> {
        const user: User = await this.usersRepository.findOne({ where: { id: userId } });
        if (!user) {
            throw new UnauthorizedException('Account no longer exists');
        }
        if (!this.matrixService.isEnabled) {
            throw new InternalServerErrorException('Matrix provisioning is not configured');
        }

        const session = await this.matrixService.provisionForUser(
            user.id,
            user.matrixUserId || null,
            user.name,
            user.username,
        );

        if (!user.matrixUserId) {
            await this.usersRepository.update({ id: user.id }, { matrixUserId: session.userId });
        }
        return session;
    }

    /**
     * Is this handle free? Powers the live "Available / Already taken" hint on
     * the sign-up form so the user finds out before they submit.
     *
     * Deliberately does not reveal anything beyond existence, which is inherent
     * to any username picker.
     */
    async checkUsernameAvailability(rawUsername: string): Promise<{ available: boolean; reason?: string }> {
        let username: string;
        try {
            username = this.matrixService.normalizeUsername(rawUsername);
        } catch (e) {
            return { available: false, reason: e?.response?.message || 'Invalid username' };
        }

        const taken = await this.usersRepository.findOne({ where: { username } });
        if (taken) {
            return { available: false, reason: 'That username is already taken' };
        }
        return { available: true };
    }

    /**
     * Is this email free to register? Powers the live "already registered" hint on
     * the sign-up form, mirroring checkUsernameAvailability.
     *
     * Like any sign-up availability check this inherently reveals whether an email
     * exists — unavoidable for the feature, which is why the endpoint is throttled.
     * Sign-IN deliberately does NOT expose this (it returns a generic error).
     */
    async checkEmailAvailability(rawEmail: string): Promise<{ available: boolean; reason?: string }> {
        const email = this.normalizeEmail(rawEmail);
        if (!email || !email.includes('@') || email.length < 5) {
            return { available: false, reason: 'Enter a valid email address' };
        }
        const taken = await this.usersRepository.findOne({ where: { email } });
        if (taken) {
            return { available: false, reason: 'That email is already registered' };
        }
        return { available: true };
    }

    /**
     * Start a password reset: email a 6-digit code to the account owner.
     *
     * ALWAYS returns { ok: true } whether or not the email exists, so it cannot be
     * used to enumerate accounts. A code is only generated and sent for an existing
     * EMAIL account (one that has a passwordHash) — Google-only accounts have no
     * password to reset and sign in with Google instead.
     */
    async forgotPassword(dto: ForgotPasswordDto): Promise<{ ok: true }> {
        const email = this.normalizeEmail(dto.email);
        const user: User = await this.usersRepository.findOne({ where: { email } });

        if (user && user.passwordHash) {
            const code = this.generateResetCode();
            const codeHash = this.hashResetCode(email, code);
            const expiresAt = new Date(Date.now() + AuthService.RESET_CODE_TTL_MS);

            // Invalidate any earlier live codes for this email so only the newest works.
            await this.passwordResetRepository.update({ email, consumed: 0 }, { consumed: 1 });
            await this.passwordResetRepository.save(
                this.passwordResetRepository.create({ email, codeHash, expiresAt }),
            );

            // Fire-and-forget: do NOT await the SMTP round-trip. Awaiting it would
            // make this branch measurably slower than the unknown/Google-only branches,
            // a timing oracle for "is this a registered password account". It also
            // keeps the request from hanging on a slow/unreachable SMTP server.
            void this.mailService.sendPasswordResetCode(email, code).catch((e) =>
                this.logger.error(`Failed to send reset code to ${email}: ${e?.message}`),
            );
        } else if (user && !user.passwordHash) {
            this.logger.log(`forgot-password for Google-only account ${email}; nothing to reset.`);
        } else {
            this.logger.log('forgot-password for an unknown email; returning ok without sending.');
        }

        return { ok: true };
    }

    /**
     * Complete a password reset: verify the code, then set the new password.
     *
     * Every failure mode (no challenge, expired, too many attempts, wrong code)
     * returns the SAME generic error so nothing about the account leaks. The code
     * is single-use and attempt-capped.
     */
    async resetPassword(dto: ResetPasswordDto): Promise<{ ok: true }> {
        const email = this.normalizeEmail(dto.email);
        const invalid = () =>
            new BadRequestException('That code is invalid or has expired. Please request a new one.');

        const record = await this.passwordResetRepository.findOne({
            where: { email, consumed: 0 },
            order: { createdAt: 'DESC' },
        });
        if (!record) throw invalid();

        if (new Date(record.expiresAt).getTime() < Date.now()) {
            await this.passwordResetRepository.update({ id: record.id }, { consumed: 1 });
            throw invalid();
        }

        // Atomically count this attempt while enforcing the cap + single-use in ONE
        // statement. A non-atomic "read attempts, check < 5, increment later" lets
        // concurrent requests each pass the check before any increment lands, which
        // defeats the per-code brute-force limit on the low-entropy 6-digit code.
        const claim: any = await this.passwordResetRepository.manager.query(
            `UPDATE password_resets SET attempts = attempts + 1
               WHERE id = ? AND consumed = 0 AND attempts < ?`,
            [record.id, AuthService.RESET_MAX_ATTEMPTS],
        );
        if (Number(claim?.affectedRows ?? 0) === 0) {
            // Cap reached or already used: burn the challenge and reject.
            await this.passwordResetRepository.update({ id: record.id }, { consumed: 1 });
            throw invalid();
        }

        const matches = this.hashResetCode(email, dto.code) === record.codeHash;
        if (!matches) {
            // The attempt was already counted atomically above.
            throw invalid();
        }

        const user: User = await this.usersRepository.findOne({ where: { email } });
        if (!user) {
            await this.passwordResetRepository.update({ id: record.id }, { consumed: 1 });
            throw invalid();
        }

        const passwordHash = await this.hashPassword(dto.newPassword);
        await this.usersRepository.update({ id: user.id }, { passwordHash });
        await this.passwordResetRepository.update({ id: record.id }, { consumed: 1 });
        this.logger.log(`Password reset completed for ${email}`);
        return { ok: true };
    }

    /** Cryptographically-random 6-digit code, zero-padded. */
    private generateResetCode(): string {
        return String(randomInt(0, 1_000_000)).padStart(6, '0');
    }

    /**
     * Keyed HMAC over `email:code` using the server-side pepper. The pepper is not
     * in the DB, so a leak of password_resets cannot brute-force the 6-digit codes
     * offline (a plain unsalted hash of a 10^6 keyspace would be trivially reversed).
     */
    private hashResetCode(email: string, code: string): string {
        return createHmac('sha256', this.resetCodePepper).update(`${email}:${code}`).digest('hex');
    }

    /**
     * The stable seed a derived handle is built from. Pure, no I/O. Strictly
     * validated the same way as a typed handle - never a lossy transform.
     */
    private usernameSeedFromEmail(email: string): string {
        const base = (email.split('@')[0] || '')
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, '')
            .replace(/^[^a-z0-9]+/, '')
            .slice(0, 24);
        return base.length >= 3 ? base : `user${base}`.slice(0, 24);
    }

    /** attempt 0 -> seed, 1 -> seed2, 2 -> seed3 ... (the historic numbering). */
    private usernameCandidate(seed: string, attempt: number): string | null {
        const candidate = attempt === 0 ? seed : `${seed}${attempt + 1}`;
        return USERNAME_RE.test(candidate) ? candidate : null;
    }

    /**
     * First candidate at-or-after `from` that is free in the Wallet DB.
     *
     * Returns the ATTEMPT INDEX alongside the name so a caller can resume from
     * `attempt + 1`. Deriving that index by parsing digits off the end of the
     * name would be wrong - a seed can legitimately end in a digit
     * ("imran.gutzz2@..." -> seed "imran.gutzz2") and the parse would then loop
     * forever on a single name.
     *
     * null = exhausted; the caller falls back to the legacy UUID localpart.
     */
    private async allocateUsernameFromSeed(
        seed: string,
        from = 0,
    ): Promise<{ username: string; attempt: number } | null> {
        for (let attempt = from; attempt < USERNAME_ALLOCATION_ATTEMPTS; attempt++) {
            const candidate = this.usernameCandidate(seed, attempt);
            if (!candidate) continue;
            const taken = await this.usersRepository.findOne({ where: { username: candidate } });
            if (!taken) return { username: candidate, attempt };
        }
        return null;
    }

    /**
     * Provision Matrix for a handle that was DERIVED from the email, never chosen.
     *
     * Synapse never frees the localpart of a deactivated account, and
     * allocateUsernameFromSeed() only sees the Wallet DB - so a derived handle
     * can collide with a name no live Clariva row holds. Because the user never
     * picked this name, quietly advancing to the next candidate is the correct
     * repair; a 409 "please choose another" is not, because the Google flow has
     * no handle picker to send them to.
     *
     * MUST NOT be used for a user-CHOSEN handle. That is why the retry lives
     * here and not inside provisionMatrix(), which email sign-up still uses
     * unchanged - there is no shared boolean that could be passed wrongly.
     */
    private async provisionMatrixForDerivedUsername(
        user: User,
        seed: string,
        firstAttempt: number,
    ): Promise<void> {
        if (!this.matrixService.isEnabled) return;
        // No derived handle at all (allocator exhausted): legacy UUID localpart,
        // nothing to rename. Identical behaviour to the chosen-handle path.
        if (!user.username) return this.provisionMatrix(user);

        let username = user.username;
        let attempt = firstAttempt;

        for (;;) {
            try {
                const session = await this.matrixService.provisionForUser(
                    user.id, null, user.name, username,
                );

                const patch: Partial<User> = { matrixUserId: session.userId };
                if (username !== user.username) patch.username = username;
                if (!user.Webuddy_name) patch.Webuddy_name = session.userId;

                await this.usersRepository.update({ id: user.id }, patch);
                user.matrixUserId = session.userId;
                if (patch.username) user.username = patch.username;
                if (patch.Webuddy_name) user.Webuddy_name = patch.Webuddy_name;
                return;
            } catch (e) {
                // ONLY a homeserver localpart collision is retryable. A homeserver
                // outage, a bad config, a BadRequest from normalizeUsername, or the
                // "stored Matrix ID does not belong to this user" tamper 409 all
                // propagate untouched and roll the signup back.
                if (!isMatrixUsernameTaken(e)) throw e;

                this.logger.warn(
                    `Derived handle "${username}" is taken on Synapse (most likely a ` +
                    'deactivated account Synapse will never free); trying the next candidate',
                );

                const next = await this.allocateUsernameFromSeed(seed, attempt + 1);
                if (!next) throw e; // exhausted: surface the original 409
                username = next.username;
                attempt = next.attempt;
            }
        }
    }

    private async issueToken(user: User): Promise<string> {
        return this.jwtService.signAsync({ sub: user.id, email: user.email });
    }

    /** Never expose passwordHash or googleId. */
    private toPublicUser(user: User): PublicUser {
        return {
            id: user.id,
            email: user.email,
            username: user.username,
            name: user.name,
            matrixUserId: user.matrixUserId,
            isConsultant: user.isConsultant,
            isGoogleAccount: !user.passwordHash,
        };
    }
}
