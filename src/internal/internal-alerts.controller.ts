import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  Query,
} from '@nestjs/common';
import { OidcService } from '../auth/oidc.service';
import { AlertsService } from '../alerts/alerts.service';
import { STATS_TOKEN_TYP } from './internal-stats.controller';

/** 5.6c: ma'lumot (ids, kim; sozlamalar) imzolangan token ichida keladi - so'rov tanasiga ishonilmaydi */
export const ALERT_TOKEN_TYP = 'alert+jwt';
export const SETTINGS_TOKEN_TYP = 'settings+jwt';

/**
 * Login serveri -> filial: ogohlantirishlar (superadmin paneli), "Ko'rdim", firma sozlamalari (5.6b).
 * Production'da nginx /api/internal/* ni tashqaridan yopadi.
 */
@Controller('internal')
export class InternalAlertsController {
  constructor(
    private readonly oidc: OidcService,
    private readonly alerts: AlertsService,
  ) {}

  @Get('alerts')
  @Header('Cache-Control', 'no-store')
  async list(
    @Headers('authorization') authorization: string | undefined,
    @Query('status') status?: string,
  ) {
    await this.oidc.verifyServiceToken(authorization, STATS_TOKEN_TYP);
    if (status !== undefined && status !== 'open' && status !== 'all')
      throw new BadRequestException('status');
    return this.alerts.list('super', {
      status: status === 'open' ? 'open' : 'all',
    });
  }

  @Post('alerts/seen')
  @HttpCode(200)
  async seen(@Headers('authorization') authorization: string | undefined) {
    const p = await this.oidc.verifyServiceToken(
      authorization,
      ALERT_TOKEN_TYP,
    );
    return this.alerts.seenBySuper(p.ids, p.by);
  }

  /** 5.6d: hisobot boti "Katta summa o'chirildi" ni yubordi */
  @Post('alerts/notified')
  @HttpCode(200)
  async notified(@Headers('authorization') authorization: string | undefined) {
    const p = await this.oidc.verifyServiceToken(
      authorization,
      ALERT_TOKEN_TYP,
    );
    return this.alerts.markNotified(p.ids);
  }

  /** 5.6d (R2): oldingi kunlik hisobotdan keyin kiritilgan o'tgan sanali kassalar */
  @Get('report/late')
  @Header('Cache-Control', 'no-store')
  async late(
    @Headers('authorization') authorization: string | undefined,
    @Query('since') since?: string,
    @Query('prevEnd') prevEnd?: string,
    @Query('before') before?: string,
  ) {
    await this.oidc.verifyServiceToken(authorization, STATS_TOKEN_TYP);
    const d = [since, prevEnd, before].map((v) => new Date(String(v ?? '')));
    if (d.some((x) => Number.isNaN(x.getTime())))
      throw new BadRequestException('since, prevEnd, before');
    return this.alerts.lateCashes(d[0], d[1], d[2]);
  }

  @Post('settings')
  @HttpCode(200)
  async settings(@Headers('authorization') authorization: string | undefined) {
    const p = await this.oidc.verifyServiceToken(
      authorization,
      SETTINGS_TOKEN_TYP,
    );
    return this.alerts.receiveSettings(p);
  }

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  async current(@Headers('authorization') authorization: string | undefined) {
    await this.oidc.verifyServiceToken(authorization, STATS_TOKEN_TYP);
    return this.alerts.settings();
  }
}
