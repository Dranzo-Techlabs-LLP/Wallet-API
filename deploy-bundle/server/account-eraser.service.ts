import { Injectable, Logger } from '@nestjs/common';
import { Connection, In } from 'typeorm';
import { User } from '../users/user.entity';
import { Expert } from '../experts/expert.entity';
import { BankDetail } from '../experts/bank-detail.entity';
import { CallIntent } from '../calls/call-intent.entity';
import { PasswordReset } from './password-reset.entity';
import { VoipToken } from '../calls/voip-token.entity';
import { UpiLookup } from '../experts/upi-lookup.entity';

/**
 * Deletes an account's personal data when its owner deletes the account.
 *
 * Kept, because tax and accounting law requires it (see the privacy policy): the wallet
 * ledger, holds, refunds and payouts. Those rows carry account IDs and amounts, not the
 * name, email or bank account.
 */
@Injectable()
export class AccountEraser {
    private readonly logger = new Logger(AccountEraser.name);

    constructor(private readonly connection: Connection) { }

    async erase(user: User): Promise<void> {
        // Usually the same ID twice.
        const matrixIds = [user.matrixUserId, user.Webuddy_name].filter(Boolean);

        await this.connection.transaction(async (manager) => {
            if (matrixIds.length) {
                // Payout account: never needed again. Past payouts recorded the account they used.
                const experts = await manager.find(Expert, { where: { expertId: In(matrixIds) } });
                if (experts.length) {
                    const ids = experts.map((expert) => expert.id);
                    await manager.delete(BankDetail, { expertId: In(ids) });
                    // Payout profile: address, phone and PAN. The Razorpay IDs stay, so past payouts reconcile.
                    await manager.update(Expert, { id: In(ids) }, {
                        bankAccountDetails: {},
                        payoutPhone: null,
                        payoutStreet: null,
                        payoutCity: null,
                        payoutState: null,
                        payoutPostalCode: null,
                        payoutPan: null,
                    });
                }
                await manager.delete(CallIntent, { callerId: In(matrixIds) });
                // Its iPhones must stop ringing for calls.
                await manager.delete(VoipToken, { matrixUserId: In(matrixIds) });
            }
            // Bank account and UPI lookups the consultant ran (holder name, account number, VPA).
            await manager.delete(UpiLookup, { userId: user.id });
            if (user.email) {
                await manager.delete(PasswordReset, { email: user.email });
            }
        });

        try {
            await this.connection.getRepository(User).delete({ id: user.id });
        } catch (error) {
            // A ledger row may still reference this one. By now the chat account is already gone,
            // so failing would strand a half-deleted account: strip the personal data instead.
            this.logger.warn(`Could not delete user row ${user.id} (${error.message}); anonymising it`);
            await this.connection.getRepository(User).update({ id: user.id }, {
                name: null,
                email: null,
                username: null,
                passwordHash: null,
                googleId: null,
                settings: null,
                Webuddy_name: null,
                matrixUserId: null,
                ...(user.phoneNumber ? { phoneNumber: `deleted-${user.id}` } : {}),
            });
        }
    }
}
