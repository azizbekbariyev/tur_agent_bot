import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
} from '@nestjs/common';
import { OidcService } from '../auth/oidc.service';
import { ShareService } from '../settings/share.service';
import { STATS_TOKEN_TYP } from './internal-stats.controller';

/** Ulush qoidasi amallari: ma'lumot (qoidalar, oy, kim) imzolangan token ichida keladi - so'rov tanasiga ishonilmaydi */
export const SHARE_TOKEN_TYP = 'share+jwt';

/**
 * 5.6a: login serveri (firma superadmini) -> filial: xodim ulushi qoidalari, oldindan ko'rish, oyni yopish.
 * Faqat login serverining xizmat kaliti bilan imzolangan, 60 soniyalik, bir martalik token (stats+jwt kabi).
 * Production'da nginx /api/internal/* ni tashqaridan yopadi.
 */
@Controller('internal/share')
export class InternalShareController {
  constructor(
    private readonly oidc: OidcService,
    private readonly share: ShareService,
  ) {}

  private async payload(authorization: string | undefined, action: string) {
    const p = await this.oidc.verifyServiceToken(
      authorization,
      SHARE_TOKEN_TYP,
    );
    if (p.action !== action) throw new BadRequestException('action');
    return p as Record<string, unknown>;
  }

  /** Qoidalar, yopilgan oylar, ogohlantirishlar (yopilgan oyda keyin o'zgargan kassalar) */
  @Get('status')
  @Header('Cache-Control', 'no-store')
  async status(@Headers('authorization') authorization: string | undefined) {
    await this.oidc.verifyServiceToken(authorization, STATS_TOKEN_TYP);
    return this.share.status();
  }

  /** To'liq qoidalar ro'yxati (versiyalar). Amal qilgan versiyalar o'zgarmaydi, yangisi - bugundan yoki keyin */
  @Post('rules')
  @HttpCode(200)
  async rules(@Headers('authorization') authorization: string | undefined) {
    const p = await this.payload(authorization, 'rules');
    return this.share.receiveRules(p.rules);
  }

  /** Oldindan ko'rish: yangi qoida o'tgan oyga qo'llansa - har xodim ulushi hozirgi bilan yonma-yon */
  @Post('preview')
  @HttpCode(200)
  async preview(@Headers('authorization') authorization: string | undefined) {
    const p = await this.payload(authorization, 'preview');
    return this.share.preview(p.rule, p.month);
  }

  /** "Oyni yopish" (superadmin); avtomatik - keyingi oyning 5-sanasida */
  @Post('close')
  @HttpCode(200)
  async close(@Headers('authorization') authorization: string | undefined) {
    const p = await this.payload(authorization, 'close');
    const by =
      typeof p.by === 'string' && p.by.trim() ? p.by.trim() : 'superadmin';
    const month = typeof p.month === 'string' ? p.month : '';
    const result = await this.share.closeMonth(month, by);
    await this.share.syncEvents();
    return result;
  }
}
