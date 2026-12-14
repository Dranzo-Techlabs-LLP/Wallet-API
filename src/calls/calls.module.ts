import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CallsController } from './calls.controller';
import { CallsService } from './calls.service';
import { CallIntent } from './call-intent.entity';
import { VoipToken } from './voip-token.entity';
import { ApnsService } from './apns.service';
import { CallRinger } from './call-ringer.service';
import { User } from '../users/user.entity';
import { AuthModule } from '../auth/auth.module';
import { MatrixModule } from '../matrix/matrix.module';

@Module({
    // ClarivaUserGuard needs JwtService (AuthModule), MatrixService and the User repository.
    imports: [TypeOrmModule.forFeature([CallIntent, VoipToken, User]), AuthModule, MatrixModule],
    controllers: [CallsController],
    providers: [CallsService, ApnsService, CallRinger],
    exports: [CallsService],
})
export class CallsModule {}
