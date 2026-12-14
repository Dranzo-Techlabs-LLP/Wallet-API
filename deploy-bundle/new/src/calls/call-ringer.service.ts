import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { VoipToken } from './voip-token.entity';
import { ApnsService } from './apns.service';
import { MatrixService } from '../matrix/matrix.service';

/** How long an iPhone may ring. Matches Element Call's ring lifetime with some slack. */
export const RING_SECONDS = 45;

/**
 * Rings the other person's iPhones when a one-to-one call starts, through PushKit VoIP pushes,
 * so the call shows on the lock screen even when Clariva isn't running.
 *
 * Both apps tell the server about a call before starting it (POST /v1/calls/type), which is
 * what triggers this, so Android callers ring iPhones without any change to the Android app.
 */
@Injectable()
export class CallRinger {
    private readonly logger = new Logger(CallRinger.name);

    constructor(
        @InjectRepository(VoipToken) private readonly tokens: Repository<VoipToken>,
        private readonly apns: ApnsService,
        private readonly matrix: MatrixService,
    ) { }

    async register(matrixUserId: string, token: string, environment: string): Promise<void> {
        await this.tokens.save({ token, matrixUserId, environment });
    }

    async unregister(matrixUserId: string, token: string): Promise<void> {
        await this.tokens.delete({ token, matrixUserId });
    }

    /** Never throws: a failed ring must not fail the call. Returns how many devices were rung. */
    async ring(roomId: string, callerId: string, isVideo: boolean): Promise<number> {
        try {
            if (!this.apns.isConfigured) {
                this.logger.warn('Not ringing: the APNs key (APNS_KEY_ID / APNS_PRIVATE_KEY) is not set');
                return 0;
            }
            // Only rooms with exactly the caller and one other person ring, and only that person.
            const members = await this.matrix.joinedMembers(roomId);
            if (!members || members.length !== 2 || !members.includes(callerId)) {
                this.logger.log(`Not ringing in ${roomId}: not a one-to-one room of ${callerId}`);
                return 0;
            }
            const calleeId = members.find((member) => member !== callerId);
            const devices = await this.tokens.find({ where: { matrixUserId: calleeId } });
            if (!devices.length) return 0;

            const callerName = (await this.matrix.displayName(callerId)) || callerId.replace(/^@/, '').split(':')[0];
            const payload = {
                roomID: roomId,
                roomDisplayName: callerName,
                callerID: callerId,
                isVideo,
                expirationDate: Date.now() + RING_SECONDS * 1000,
            };

            const stale: string[] = [];
            let rung = 0;
            await Promise.all(devices.map(async (device) => {
                const result = await this.apns.sendVoip(device.token, device.environment, payload, RING_SECONDS);
                if (result.status === 200) {
                    rung++;
                } else if (result.status === 410 || ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'].includes(result.reason)) {
                    stale.push(device.token);
                } else {
                    this.logger.warn(`VoIP push to a device of ${calleeId} failed: ${result.status} ${result.reason || ''}`);
                }
            }));
            if (stale.length) {
                await this.tokens.delete({ token: In(stale) });
            }
            this.logger.log(`Rang ${rung} of ${devices.length} device(s) of ${calleeId} for a ${isVideo ? 'video' : 'voice'} call in ${roomId}`);
            return rung;
        } catch (error) {
            this.logger.error(`Ringing for ${roomId} failed: ${error.message}`);
            return 0;
        }
    }
}
