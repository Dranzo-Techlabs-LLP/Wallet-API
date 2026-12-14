import { IsIn, IsOptional, IsString, Matches } from 'class-validator';

export class VoipTokenDto {
    /** The PushKit token as hex. */
    @IsString()
    @Matches(/^[0-9a-f]{32,200}$/i)
    token: string;

    @IsOptional()
    @IsIn(['production', 'sandbox'])
    environment?: 'production' | 'sandbox';
}
