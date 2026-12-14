import { Entity, PrimaryColumn, Column, UpdateDateColumn } from 'typeorm';

/** An iPhone's PushKit VoIP token: lets the server ring the device for an incoming call. */
@Entity('voip_tokens')
export class VoipToken {
    /** Hex device token. A token belongs to one device, so it moves to whoever signs in there last. */
    @PrimaryColumn({ type: 'varchar', length: 200 })
    token: string;

    @Column({ type: 'varchar', length: 255 })
    matrixUserId: string;

    /** 'production' for TestFlight and App Store builds, 'sandbox' for builds run from Xcode. */
    @Column({ type: 'varchar', length: 16, default: 'production' })
    environment: string;

    @UpdateDateColumn()
    updatedAt: Date;
}
