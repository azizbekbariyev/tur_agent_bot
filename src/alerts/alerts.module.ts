import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { Alert, AlertSetting } from '../bot/models/alert';
import { Cash } from '../bot/models/cash';
import { User } from '../bot/models/user';
import { AlertsService } from './alerts.service';
import { AlertsController } from './alerts.controller';

/** 5.6c: ogohlantirishlar (filial) */
@Module({
  imports: [TypeOrmModule.forFeature([Alert, AlertSetting, Cash, User])],
  controllers: [AlertsController],
  providers: [AlertsService, JwtService],
  exports: [AlertsService],
})
export class AlertsModule {}
