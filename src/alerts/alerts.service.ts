import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import { Alert, AlertSetting, type AlertKind } from '../bot/models/alert';
import { Cash } from '../bot/models/cash';
import { Money } from '../bot/models/money';
import { User } from '../bot/models/user';
import {
  ACTIVE_STATUS_SQL,
  BRUTTO_UZS_SQL,
  PROFIT_SQL,
  cashLabel,
  getBrutto,
  getProfit,
  isActiveStatus,
  toUZS,
} from '../cash/cash.utils';
import { scheduledJobsEnabled } from '../common/flags';

const SETTING_ID = 1;
/** snapshot maydoni - faqat matn (boshqa tur bo'lsa bo'sh) */
const str = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
const num = (v: unknown) => Number(v ?? 0) || 0;
const round2 = (n: number) => Math.round(n * 100) / 100;
const fullName = (
  u?: { firstName?: string; lastName?: string | null } | null,
) => (u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '');

export interface AlertSettings {
  lowProfitPct: number;
  bigDeleteUzs: number;
  lowProfitEnabled: boolean;
  bigDeleteEnabled: boolean;
  alertsFrom: Date;
  receivedAt: Date | null;
}

/**
 * 5.6c: ogohlantirishlar (egasining qarorlari S3, B2, C1-C3).
 * - "Foyda juda kam": foyda < chegara x tushum; kassa saqlanganda/holati o'zgarganda; foyda tuzalsa yoki kassa
 *   o'chirilsa/bekor qilinsa - o'zi yopiladi. Faqat yangi kod ishga tushgandan keyin ochilgan yoki saqlangan
 *   kassalar (C2).
 * - "Katta summa o'chirildi": kassa (tushum) yoki bitta to'lov (so'mda) >= chegara. To'lov bazadan butunlay
 *   o'chiriladi - ma'lumot (snapshot) o'chirishdan OLDIN yoziladi, o'sha tranzaksiyada.
 * Chegaralar - login serveridan (5.6b); kelmagan bo'lsa standart: 3%, 10 000 000, ikkalasi yoqiq.
 */
@Injectable()
export class AlertsService implements OnModuleInit {
  private readonly logger = new Logger(AlertsService.name);

  constructor(
    @InjectRepository(Alert) private readonly alertRepo: Repository<Alert>,
    @InjectRepository(AlertSetting)
    private readonly settingRepo: Repository<AlertSetting>,
    @InjectRepository(Cash) private readonly cashRepo: Repository<Cash>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly dataSource: DataSource,
  ) {}

  async onModuleInit() {
    // alerts_from - yangi kod birinchi marta ishga tushgan vaqt (keyin o'zgarmaydi)
    await this.settingRepo
      .createQueryBuilder()
      .insert()
      .values({ id: SETTING_ID, alertsFrom: new Date() })
      .orIgnore()
      .execute();
  }

  async settings(manager?: EntityManager): Promise<AlertSettings> {
    const repo = manager
      ? manager.getRepository(AlertSetting)
      : this.settingRepo;
    let s = await repo.findOne({ where: { id: SETTING_ID } });
    if (!s) {
      await this.onModuleInit();
      s = await repo.findOneOrFail({ where: { id: SETTING_ID } });
    }
    return {
      lowProfitPct: num(s.lowProfitPct),
      bigDeleteUzs: num(s.bigDeleteUzs),
      lowProfitEnabled: s.lowProfitEnabled,
      bigDeleteEnabled: s.bigDeleteEnabled,
      alertsFrom: s.alertsFrom,
      receivedAt: s.receivedAt,
    };
  }

  /** Login serveridan (imzolangan, 5.6b Sozlamalar). Keyin "Foyda juda kam" qayta baholanadi */
  async receiveSettings(p: Record<string, unknown>) {
    const pct = p.lowProfitPct;
    const big = p.bigDeleteUzs;
    const alerts = (p.alerts ?? {}) as Record<string, { enabled?: unknown }>;
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 50)
      throw new BadRequestException('lowProfitPct');
    if (
      typeof big !== 'number' ||
      !Number.isInteger(big) ||
      big < 0 ||
      big > 100_000_000_000
    )
      throw new BadRequestException('bigDeleteUzs');
    const enabled = (k: string) => {
      const v = alerts[k]?.enabled;
      if (typeof v !== 'boolean') throw new BadRequestException(`alerts.${k}`);
      return v;
    };
    const lowProfitEnabled = enabled('lowProfit');
    const bigDeleteEnabled = enabled('bigDelete');
    await this.settings();
    await this.settingRepo.update(
      { id: SETTING_ID },
      {
        lowProfitPct: String(pct),
        bigDeleteUzs: String(big),
        lowProfitEnabled,
        bigDeleteEnabled,
        receivedAt: new Date(),
      },
    );
    this.logger.log(
      `Ogohlantirish sozlamalari login serveridan: ${pct}%, ${big} so'm, kam foyda ${lowProfitEnabled ? 'yoqiq' : "o'chiq"}, katta o'chirish ${bigDeleteEnabled ? 'yoqiq' : "o'chiq"}`,
    );
    const changed = await this.sweep();
    return { ok: true, reevaluated: changed };
  }

  private async loadCash(m: EntityManager, cashId: number) {
    return m.getRepository(Cash).findOne({
      where: { id: cashId },
      relations: { brutto: true, cashServices: true, user: true },
    });
  }

  /**
   * "Foyda juda kam" ni baholash (kassa saqlangandan keyin, o'sha tranzaksiyada).
   * Qaytaradi: 'created' | 'updated' | 'resolved' | null.
   */
  async evaluateCash(
    m: EntityManager,
    cashId: number,
    actorId: number | null,
    s?: AlertSettings,
  ) {
    const st = s ?? (await this.settings(m));
    const cash = await this.loadCash(m, cashId);
    const repo = m.getRepository(Alert);
    const open = await repo.findOne({
      where: { kind: 'low_profit', cashId, resolvedAt: IsNull() },
    });
    if (!cash) return null;
    const active = !cash.isDeleted && isActiveStatus(cash.status);
    const brutto = getBrutto(cash);
    const profit = getProfit(cash);
    const low = brutto > 0 && profit < (st.lowProfitPct / 100) * brutto;
    if (active && low && st.lowProfitEnabled) {
      const fields = {
        amountUzs: String(round2(brutto)),
        profitUzs: String(round2(profit)),
        profitPct: String(round2((profit / brutto) * 100)),
        threshold: String(st.lowProfitPct),
        cashNo: cashLabel(cash),
        employeeId: cash.user?.id ?? null,
        snapshot: {
          destination: cash.destination ?? '',
          employee: fullName(cash.user),
        },
      };
      if (open) {
        await repo.update({ id: open.id }, fields);
        return 'updated';
      }
      await repo.insert({ kind: 'low_profit', cashId, actorId, ...fields });
      return 'created';
    }
    if (open) {
      const reason = cash.isDeleted
        ? "o'chirildi"
        : !isActiveStatus(cash.status)
          ? cash.status === 'cancelled'
            ? 'bekor qilindi'
            : 'qoralama'
          : !st.lowProfitEnabled
            ? "ogohlantirish o'chirilgan"
            : 'tuzatildi';
      await repo.update(
        { id: open.id },
        { resolvedAt: new Date(), resolvedReason: reason },
      );
      return 'resolved';
    }
    return null;
  }

  /** Kassa o'chirilganda (o'chirishdan keyin, o'sha tranzaksiyada) */
  async onCashDeleted(m: EntityManager, cashId: number, actorId: number) {
    const st = await this.settings(m);
    await this.evaluateCash(m, cashId, actorId, st); // ochiq "kam foyda" yopiladi
    const cash = await this.loadCash(m, cashId);
    if (!cash || !st.bigDeleteEnabled) return;
    const brutto = getBrutto(cash);
    if (brutto < st.bigDeleteUzs) return;
    await m.getRepository(Alert).insert({
      kind: 'big_delete_cash',
      cashId,
      cashNo: cashLabel(cash),
      amountUzs: String(round2(brutto)),
      threshold: String(st.bigDeleteUzs),
      employeeId: cash.user?.id ?? null,
      actorId,
      snapshot: {
        destination: cash.destination ?? '',
        employee: fullName(cash.user),
        status: cash.status,
        brutto: num(cash.brutto?.amount),
        currency: cash.brutto?.currency ?? 'UZS',
        rate: num(cash.brutto?.currency_amount),
      },
    });
  }

  /** To'lovlar o'chirilishidan OLDIN (o'sha tranzaksiyada): har bir to'lov alohida, so'mda >= chegara */
  async onMoneysDeleting(
    m: EntityManager,
    cash: Pick<Cash, 'id' | 'cash_number' | 'seq_no' | 'destination'> & {
      user?: User | null;
    },
    moneys: Money[],
    actorId: number,
  ) {
    const st = await this.settings(m);
    if (!st.bigDeleteEnabled || !moneys.length) return 0;
    let n = 0;
    for (const money of moneys) {
      const uzs = toUZS(
        num(money.money_received),
        money.currency,
        num(money.currency_amount),
      );
      if (uzs < st.bigDeleteUzs) continue;
      await m.getRepository(Alert).insert({
        kind: 'big_delete_money',
        cashId: cash.id,
        cashNo: cashLabel(cash),
        amountUzs: String(round2(uzs)),
        threshold: String(st.bigDeleteUzs),
        employeeId: cash.user?.id ?? null,
        actorId,
        snapshot: {
          moneyId: money.id,
          amount: num(money.money_received),
          currency: money.currency,
          rate: num(money.currency_amount),
          type: money.type,
          destination: cash.destination ?? '',
          employee: fullName(cash.user),
        },
      });
      n++;
    }
    return n;
  }

  /**
   * Qayta baholash: chegara o'zgarganda va har kuni 00:20. Faqat alerts_from dan keyin ochilgan yoki
   * saqlangan kassalar (C2) va ochiq ogohlantirishi bor kassalar.
   */
  async sweep() {
    const st = await this.settings();
    const rows: { id: number }[] = await this.cashRepo.query(
      `SELECT id FROM cash WHERE (created_at >= $1 OR updated_at >= $1)
       UNION SELECT cash_id FROM alert WHERE kind = 'low_profit' AND resolved_at IS NULL`,
      [st.alertsFrom],
    );
    let changed = 0;
    for (const { id } of rows) {
      const r = await this.dataSource.transaction((m) =>
        this.evaluateCash(m, Number(id), null, st),
      );
      if (r) changed++;
    }
    return changed;
  }

  @Cron('20 0 * * *', { timeZone: 'Asia/Tashkent' })
  async sweepJob() {
    if (!scheduledJobsEnabled()) return; // test nusxa
    try {
      await this.sweep();
    } catch (error) {
      this.logger.error(`Ogohlantirishlarni qayta baholash: ${String(error)}`);
    }
  }

  /**
   * Ro'yxat. audience: 'admin' - filial admini (faqat "Foyda juda kam", C3 bo'yicha o'z "Ko'rdim"i);
   * 'super' - superadmin paneli (hammasi).
   */
  async list(
    audience: 'admin' | 'super',
    opts: { status?: 'open' | 'all'; limit?: number } = {},
  ) {
    const qb = this.alertRepo
      .createQueryBuilder('a')
      .orderBy('a.created_at', 'DESC')
      .addOrderBy('a.id', 'DESC')
      .limit(Math.min(opts.limit ?? 200, 500));
    if (audience === 'admin') qb.where("a.kind = 'low_profit'");
    if (opts.status === 'open') {
      // ochiq: "kam foyda" yopilmagan; "katta o'chirish" - ko'rilmagan (bu auditoriya uchun)
      qb.andWhere(
        audience === 'admin'
          ? 'a.resolved_at IS NULL AND a.seen_admin_at IS NULL'
          : // superadmin: "kam foyda" - faqat yopilmagani (yopilgani ko'rilmagan bo'lsa ham "ochiq" emas -
            // sanoq bilan bir xil; 5.6d Telegram ham shu ro'yxatga tayanadi); "katta o'chirish" - ko'rilmagani
            "((a.kind = 'low_profit' AND a.resolved_at IS NULL) OR (a.kind <> 'low_profit' AND a.seen_super_at IS NULL))",
      );
    }
    const alerts = await qb.getMany();
    const ids = [
      ...new Set(
        alerts
          .flatMap((a) => [a.employeeId, a.actorId, a.seenAdminBy])
          .filter((x): x is number => !!x),
      ),
    ];
    const users = ids.length
      ? await this.userRepo.find({
          where: { id: In(ids) },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            accountId: true,
          },
        })
      : [];
    const who = (id: number | null) => {
      const u = users.find((x) => x.id === id);
      return u
        ? { id: u.id, name: fullName(u), accountId: u.accountId ?? null }
        : null;
    };
    const counts = await this.counts(audience);
    return {
      counts,
      items: alerts.map((a) => ({
        id: a.id,
        kind: a.kind,
        cashId: a.cashId,
        cashNo: a.cashNo,
        amountUzs: num(a.amountUzs),
        profitUzs: a.profitUzs === null ? null : num(a.profitUzs),
        profitPct: a.profitPct === null ? null : num(a.profitPct),
        threshold: num(a.threshold),
        destination: str(a.snapshot?.destination),
        payment:
          a.kind === 'big_delete_money'
            ? {
                amount: num(a.snapshot?.amount),
                currency: str(a.snapshot?.currency),
                rate: num(a.snapshot?.rate),
                type: str(a.snapshot?.type),
              }
            : null,
        employee:
          who(a.employeeId) ??
          (a.snapshot?.employee
            ? { id: null, name: str(a.snapshot.employee), accountId: null }
            : null),
        actor: who(a.actorId),
        createdAt: a.createdAt,
        resolvedAt: a.resolvedAt,
        resolvedReason: a.resolvedReason,
        seenAdmin: a.seenAdminAt
          ? { by: who(a.seenAdminBy), at: a.seenAdminAt }
          : null,
        seenSuper: a.seenSuperAt
          ? { by: a.seenSuperBy, at: a.seenSuperAt }
          : null,
        // 5.6d: Telegram'ga "darhol" yuborilgan vaqt
        notifiedAt: a.notifiedAt,
      })),
    };
  }

  private async counts(audience: 'admin' | 'super') {
    const [row]: { low: string; big: string; unseen: string }[] =
      await this.alertRepo.query(
        audience === 'admin'
          ? `SELECT count(*) FILTER (WHERE kind = 'low_profit' AND resolved_at IS NULL) AS low, 0 AS big,
                  count(*) FILTER (WHERE kind = 'low_profit' AND resolved_at IS NULL AND seen_admin_at IS NULL) AS unseen
           FROM alert`
          : `SELECT count(*) FILTER (WHERE kind = 'low_profit' AND resolved_at IS NULL) AS low,
                  count(*) FILTER (WHERE kind <> 'low_profit' AND seen_super_at IS NULL) AS big,
                  count(*) FILTER (WHERE seen_super_at IS NULL AND (kind <> 'low_profit' OR resolved_at IS NULL)) AS unseen
           FROM alert`,
      );
    return {
      lowProfitOpen: num(row?.low),
      bigDeleteUnseen: num(row?.big),
      unseen: num(row?.unseen),
    };
  }

  /** "Ko'rdim" - filial admini (C3: alohida). Faqat "Foyda juda kam" */
  async seenByAdmin(ids: number[], userId: number) {
    const list = await this.alertRepo.find({ where: { id: In(ids) } });
    if (list.length !== ids.length || list.some((a) => a.kind !== 'low_profit'))
      throw new NotFoundException('Ogohlantirish topilmadi');
    await this.alertRepo
      .createQueryBuilder()
      .update()
      .set({ seenAdminBy: userId, seenAdminAt: () => 'now()' })
      .where('id IN (:...ids) AND seen_admin_at IS NULL', { ids })
      .execute();
    return { ok: true };
  }

  /** "Ko'rdim" - superadmin (login serveridan, imzolangan) */
  async seenBySuper(ids: unknown, by: unknown) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 500 ||
      !ids.every((x) => Number.isInteger(x) && x > 0)
    )
      throw new BadRequestException('ids');
    const username =
      typeof by === 'string' && /^[a-z0-9_.]{3,30}$/.test(by) ? by : null;
    if (!username) throw new BadRequestException('by');
    const res = await this.alertRepo
      .createQueryBuilder()
      .update()
      .set({ seenSuperBy: username, seenSuperAt: () => 'now()' })
      .where('id IN (:...ids) AND seen_super_at IS NULL', { ids })
      .execute();
    return { ok: true, updated: res.affected ?? 0 };
  }

  static kinds: AlertKind[] = [
    'low_profit',
    'big_delete_cash',
    'big_delete_money',
  ];

  /** 5.6d: hisobot boti "Katta summa o'chirildi" ni yubordi (login serveridan, imzolangan) */
  async markNotified(ids: unknown) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 500 ||
      !ids.every((x) => Number.isInteger(x) && x > 0)
    )
      throw new BadRequestException('ids');
    const res = await this.alertRepo
      .createQueryBuilder()
      .update()
      .set({ notifiedAt: () => 'now()' })
      .where('id IN (:...ids) AND notified_at IS NULL', { ids })
      .execute();
    return { ok: true, updated: res.affected ?? 0 };
  }

  /**
   * 5.6d (egasi, R2): kunlik hisobot "bugun 00:00-21:00" (kassa sanasi bo'yicha). Hech qaysi hisobotdan tushib
   * qolmasligi uchun - "oldingi hisobotdan keyin kiritilgan o'tgan sanali kassalar":
   *   kassa sanasi < before (bugungi davr boshi) VA (kiritilgan > since (oldingi hisobot vaqti) YOKI
   *   kassa sanasi >= prevEnd (oldingi hisobot davri tugagan payt, kecha 21:00)).
   * Kiritilgan vaqt = kassaning birinchi holat tarixi yozuvi (har yangi kassada yoziladi; "Kassa sanasi"
   * o'zgartirilsa ham o'zgarmaydi). Tarixi yo'q eski kassalar faqat ikkinchi shart bilan.
   */
  async lateCashes(since: Date, prevEnd: Date, before: Date) {
    const [row]: { n: string; brutto: string; profit: string }[] =
      await this.cashRepo.query(
        `SELECT count(*) AS n, COALESCE(sum(${BRUTTO_UZS_SQL}), 0) AS brutto, COALESCE(sum(${PROFIT_SQL}), 0) AS profit
       FROM cash c LEFT JOIN brutto b ON b.id = c.brutto_id
       LEFT JOIN LATERAL (SELECT min(h.created_at) AS entered FROM cash_status_history h WHERE h.cash_id = c.id) e ON true
       WHERE c.is_deleted = false AND ${ACTIVE_STATUS_SQL} AND c.created_at < $3
         AND (e.entered > $1 OR c.created_at >= $2)`,
        [since, prevEnd, before],
      );
    return {
      count: num(row?.n),
      brutto: Math.round(num(row?.brutto)),
      profit: Math.round(num(row?.profit)),
    };
  }
}
