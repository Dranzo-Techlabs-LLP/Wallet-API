import { Controller, Post, Get, Delete, Body, Query, Req, UseGuards, HttpCode, NotFoundException } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CallsService } from './calls.service';
import { CallRinger } from './call-ringer.service';
import { ClarivaUserGuard } from '../auth/clariva-user.guard';
import { User } from '../users/user.entity';
import { VoipTokenDto } from './dto/voip-token.dto';

/**
 * Per-room call-type record. The Matrix rtc-notification event has no
 * voice/video field, so the caller app POSTs the chosen type right before
 * starting a call and the receiver app GETs it when the ring push arrives —
 * driving the incoming-call notification label and the camera default.
 */
@Controller('v1/calls')
export class CallsController {
    constructor(
        private readonly callsService: CallsService,
        private readonly ringer: CallRinger,
        @InjectRepository(User) private readonly users: Repository<User>,
    ) {}

    /** Also rings the other person's iPhones; that runs in the background so the call isn't delayed. */
    @Post('type')
    @UseGuards(ThrottlerGuard)
    @Throttle(30, 60)
    async setType(@Body() body: { roomId: string; callType: string; callerId?: string }) {
        const result = await this.callsService.setType(body.roomId, body.callType, body.callerId);
        if (body.callerId) {
            void this.ringer.ring(body.roomId, body.callerId, body.callType === 'video');
        }
        return result;
    }

    /** Registers this iPhone's PushKit token so incoming calls ring it while Clariva is closed. */
    @Post('voip-token')
    @UseGuards(ClarivaUserGuard)
    @HttpCode(200)
    async registerVoipToken(@Req() request: any, @Body() dto: VoipTokenDto) {
        await this.ringer.register(await this.matrixIdOf(request.user.id), dto.token, dto.environment || 'production');
        return { registered: true };
    }

    @Delete('voip-token')
    @UseGuards(ClarivaUserGuard)
    async unregisterVoipToken(@Req() request: any, @Body() dto: VoipTokenDto) {
        await this.ringer.unregister(await this.matrixIdOf(request.user.id), dto.token);
        return { registered: false };
    }

    private async matrixIdOf(userId: string): Promise<string> {
        const user = await this.users.findOne({ where: { id: userId } });
        const matrixId = user?.matrixUserId || user?.Webuddy_name;
        if (!matrixId) throw new NotFoundException('Account not found');
        return matrixId;
    }

    @Get('type')
    getType(@Query('roomId') roomId: string) {
        return this.callsService.getType(roomId);
    }
}
