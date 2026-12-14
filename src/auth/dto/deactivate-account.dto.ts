import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Deactivation is authorised by re-authentication, not by a session token:
 * either the Clariva password, or - for Google/Apple accounts, which have none -
 * a fresh Google ID token or Apple identity token verified server-side against
 * the account's email.
 */
export class DeactivateAccountDto {
    @IsString()
    @MaxLength(255)
    matrixUserId: string;

    @IsString()
    @IsOptional()
    @MinLength(1)
    @MaxLength(200)
    password?: string;

    @IsString()
    @IsOptional()
    @MinLength(20)
    @MaxLength(4096)
    googleIdToken?: string;

    /** For accounts made with Sign in with Apple: a fresh Apple identity token. */
    @IsString()
    @IsOptional()
    @MinLength(20)
    @MaxLength(8192)
    appleIdToken?: string;

    /** With appleIdToken: the one-time code used to revoke the app's Apple sign-in. */
    @IsString()
    @IsOptional()
    @MinLength(1)
    @MaxLength(2048)
    appleAuthorizationCode?: string;

    /** Also erase message content on the homeserver, not just disable the account. */
    @IsBoolean()
    @IsOptional()
    eraseData?: boolean;
}
