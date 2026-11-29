import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../common/guard/jwt-auth.guard';
import { requireAdmin } from '../common/roles';
import { UserReq } from '../types/user.type';
import { AlertsService } from './alerts.service';

/**
 * 5.6c: filial admini (TZ 7.3) - "Foyda juda kam" ogohlantirishlari va "Ko'rdim".
 * Xodim (EMPLOYEE) va buxgalter ko'rmaydi. "Katta summa o'chirildi" - faqat superadmin paneli.
 */
@Controller('alerts')
@UseGuards(JwtAuthGuard)
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  list(@Req() req: { user: UserReq }, @Query('status') status?: string) {
    requireAdmin(req.user);
    if (status !== undefined && status !== 'open' && status !== 'all')
      throw new BadRequestException('status');
    return this.alerts.list('admin', {
      status: status === 'all' ? 'all' : 'open',
    });
  }

  @Post(':id/seen')
  seen(@Req() req: { user: UserReq }, @Param('id', ParseIntPipe) id: number) {
    requireAdmin(req.user);
    return this.alerts.seenByAdmin([id], req.user.id);
  }
}
