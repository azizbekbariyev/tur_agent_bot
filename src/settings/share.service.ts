import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron } from '@nestjs/schedule';
import { Repository } from 'typeorm';
import { Cash } from '../bot/models/cash';
import { User } from '../bot/models/user';
import { ShareRuleRow } from '../bot/models/share_rule';
import {
  ShareMonthEvent,
  ShareMonthRow,
  type ShareMonthUser,
} from '../bot/models/share_month';
import { SettingsService } from './settings.service';
import { getProfit, isActiveStatus } from '../cash/cash.utils';
import { tashkentDate, tashkentWeekday } from '../common/date';
import { scheduledJobsEnabled } from '../common/flags';
import {
  averageRate,
  computeMonth,
  dayLabel,
  monthsToAutoClose,
  ruleFor,
  type CashBonus,
  type ShareCash,
  type ShareRule,
  type TierStep,
} from '../cash/share-engine';

export interface ParticipantBonus extends CashBonus {
  userId: number;
  month: string; // YYYY-MM
  closed?: boolean; // oy yopilgan - yakuniy (muzlatilgan) ulush
  late?: boolean; // yopilgandan keyin qo'shilgan kassa - alohida hisob (2.3a)
}

const LEGACY_FROM = '2000-01-01';
const monthOf = (day: string) => day.slice(0, 7);
const prevMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_NAMES = [
  'yanvar',
  'fevral',
  'mart',
  'aprel',
  'may',
  'iyun',
  'iyul',
  'avgust',
  'sentabr',
  'oktabr',
  'noyabr',
  'dekabr',
];
export const monthName = (m: string) =>
  MONTH_NAMES[Number(m.slice(5, 7)) - 1] ?? m;
/** Kassa holati izi (yopilgan oy bilan solishtirish uchun): foyda va xodimlar */
const fingerprintOf = (profit: number, users: number[]) =>
  `${Math.round(profit)}|${[...users].sort((a, b) => a - b).join(',')}`;
const participantsOf = (c: Cash) => [
  ...new Set(
    [c.user?.id, c.additionalUser?.id].filter((x): x is number => !!x),
  ),
];

/**
 * 5.6a: kassa bo'yicha xodim ulushi (bonus foizlari tizimi) - barcha hisoblar (dashboard, Sof foyda,
 * reyting jadvali, /me/stats, xodim kassalari, Excel) shu yerdan oladi.
 * Kassalar uchun user, additionalUser, brutto (va bo'lsa cashServices) yuklangan bo'lishi kerak.
 */
@Injectable()
export class ShareService {
  private readonly logger = new Logger(ShareService.name);

  constructor(
    @InjectRepository(ShareRuleRow)
    private readonly ruleRepo: Repository<ShareRuleRow>,
    @InjectRepository(Cash) private readonly cashRepo: Repository<Cash>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(ShareMonthRow)
    private readonly monthRepo: Repository<ShareMonthRow>,
    @InjectRepository(ShareMonthEvent)
    private readonly eventRepo: Repository<ShareMonthEvent>,
    private readonly settings: SettingsService,
  ) {}

  /**
   * Amaldagi qoidalar (effectiveFrom bo'yicha). Login serveridan hali kelmagan bo'lsa - filial sozlamasidagi foiz
   * (eski qoida: juma x1,25 = +25% asosiydan). Birinchi kelgan qoida sanasidan oldingi kassalar ham eski qoidada
   * qoladi (yangi qoida orqaga ta'sir qilmaydi); filial foizi shundan keyin qulflanadi (SettingsService.update).
   */
  async rules(): Promise<ShareRule[]> {
    const rows = await this.ruleRepo.find({ order: { effectiveFrom: 'ASC' } });
    const pct = await this.settings.getSharePercent();
    const legacy: ShareRule = {
      id: 'default',
      effectiveFrom: LEGACY_FROM,
      basePct: pct,
      dayBonus: { '5': pct * 0.25 },
      tiers: null,
    };
    const list: ShareRule[] = rows.map((r) => ({
      id: r.id,
      effectiveFrom: r.effectiveFrom,
      basePct: Number(r.basePct),
      dayBonus: r.dayBonus ?? {},
      tiers: r.tiers ?? null,
    }));
    if (!list.length || list[0].effectiveFrom > LEGACY_FROM)
      list.unshift(legacy);
    return list;
  }

  async managedByLoginServer(): Promise<boolean> {
    return (await this.ruleRepo.count()) > 0;
  }

  /** Filialning oy o'rtacha dollar kursi (T1); oyda dollar kassa yo'q bo'lsa - oldingi oy (12 oygacha) */
  async monthAvgRate(month: string): Promise<number | null> {
    let m = month;
    for (let i = 0; i < 12; i++) {
      const rows: { rate: string }[] = await this.cashRepo.query(
        `SELECT b.currency_amount AS rate FROM cash c JOIN brutto b ON b.id = c.brutto_id
         WHERE c.is_deleted = false AND c.status NOT IN ('draft','cancelled') AND b.currency = 'USD'
           AND to_char(c.created_at AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM') = $1`,
        [m],
      );
      const avg = averageRate(rows.map((r) => Number(r.rate)));
      if (avg) return avg;
      m = prevMonth(m);
    }
    return null;
  }

  private toShareCash(c: Cash, userId: number): ShareCash | null {
    const owner = c.user?.id === userId;
    const extra = c.additionalUser?.id === userId;
    if (!owner && !extra) return null;
    const share = c.additionalUser ? (owner ? 0.5 : 0) + (extra ? 0.5 : 0) : 1;
    const day = tashkentDate(c.created_at);
    const usd =
      c.brutto && c.brutto.currency === 'USD'
        ? Number(c.brutto.currency_amount) || null
        : null;
    return {
      id: c.id,
      day,
      weekday: tashkentWeekday(c.created_at),
      profit: getProfit(c),
      share,
      usdRate: usd,
    };
  }

  private async monthCashes(month: string): Promise<Cash[]> {
    return this.cashRepo
      .createQueryBuilder('c')
      .leftJoinAndSelect('c.brutto', 'b')
      .leftJoinAndSelect('c.cashServices', 'cs')
      .leftJoinAndSelect('c.user', 'su')
      .leftJoinAndSelect('c.additionalUser', 'sau')
      .where('c.is_deleted = false')
      .andWhere(`c.status NOT IN ('draft','cancelled')`)
      .andWhere(
        `to_char(c.created_at AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM') = :m`,
        { m: month },
      )
      .getMany();
  }

  /**
   * Har kassa va har ishtirokchi (egasi, qo'shimcha xodim) uchun ulush.
   * Natija: cashId -> [{ userId, bonus, ... }]. Faol bo'lmagan kassalar uchun ulush yo'q (avvalgidek).
   */
  async bonusesFor(cashes: Cash[]): Promise<Map<number, ParticipantBonus[]>> {
    const result = new Map<number, ParticipantBonus[]>();
    const active = cashes.filter(
      (c) => isActiveStatus(c.status) && !c.isDeleted,
    );
    if (!active.length) return result;
    const rules = await this.rules();
    const monthlyRuleIds = new Set(
      rules.filter((r) => r.tiers?.basis === 'monthly').map((r) => r.id),
    );
    const needRate = rules.some((r) => r.tiers);
    // (oy, xodim) -> hisoblanadigan kassalar
    const groups = new Map<
      string,
      { month: string; userId: number; list: Cash[] }
    >();
    const add = (month: string, userId: number, c: Cash) => {
      const k = `${month}|${userId}`;
      const g = groups.get(k) ?? { month, userId, list: [] };
      if (!g.list.some((x) => x.id === c.id)) g.list.push(c);
      groups.set(k, g);
    };
    const months = new Set<string>();
    for (const c of active) {
      const month = monthOf(tashkentDate(c.created_at));
      months.add(month);
      for (const u of [c.user?.id, c.additionalUser?.id])
        if (u) add(month, u, c);
    }
    // Oylik pog'onali qoidada xodimning butun oy foydasi kerak - oyning barcha kassalari olinadi
    if (monthlyRuleIds.size) {
      for (const month of months) {
        for (const c of await this.monthCashes(month)) {
          for (const u of [c.user?.id, c.additionalUser?.id])
            if (u && groups.has(`${month}|${u}`)) add(month, u, c);
        }
      }
    }
    const closed = await this.closedMonths([...months]);
    const rates = new Map<string, number | null>();
    if (needRate)
      for (const m of months)
        if (!closed.has(m)) rates.set(m, await this.monthAvgRate(m));
    const wanted = new Set(active.map((c) => c.id));
    for (const g of groups.values()) {
      const frozen = closed.get(g.month);
      if (frozen) {
        // T4: yopilgan oy - yakuniy ulush o'zgarmaydi; yangi (kechikkan) kassa - oyning samarali foizi + kun bonusi
        const fu = frozen.results.find((r) => r.userId === g.userId);
        for (const c of g.list) {
          if (!wanted.has(c.id)) continue;
          const arr = result.get(c.id) ?? [];
          const fc = fu?.cashes.find((x) => x.id === c.id);
          if (fc) {
            arr.push({
              id: c.id,
              bonus: fc.bonus,
              tierPct: fu?.tierPct ?? null,
              basePct: fc.basePct,
              dayBonusPct: fc.dayBonusPct,
              ruleId: fc.ruleId,
              userId: g.userId,
              month: g.month,
              closed: true,
            });
          } else {
            const sc = this.toShareCash(c, g.userId);
            if (sc)
              arr.push({
                ...this.lateBonus(rules, sc, fu),
                userId: g.userId,
                month: g.month,
                closed: true,
                late: true,
              });
          }
          result.set(c.id, arr);
        }
        continue;
      }
      const items = g.list
        .map((c) => this.toShareCash(c, g.userId))
        .filter((x): x is ShareCash => !!x);
      const r = computeMonth(rules, items, rates.get(g.month) ?? null);
      for (const b of r.cashes) {
        if (!wanted.has(b.id)) continue;
        const arr = result.get(b.id) ?? [];
        arr.push({ ...b, userId: g.userId, month: g.month });
        result.set(b.id, arr);
      }
    }
    return result;
  }

  /**
   * Kechikkan kassa (yopilgan oyga keyin qo'shilgan): yopilgan oydagi xodimning samarali foizi + o'sha kun bonusi.
   * Xodimning o'sha oyda yakuniy natijasi bo'lmasa - kassa sanasidagi qoida bo'yicha yakka o'zi hisoblanadi
   * (oylik pog'onada: shu kassaning o'zi oylik foyda sifatida; kurs - kassaning o'zi yoki keyingi oylardan emas, null).
   */
  private lateBonus(
    rules: ShareRule[],
    sc: ShareCash,
    fu: ShareMonthUser | undefined,
  ): CashBonus {
    const rule = ruleFor(rules, sc.day);
    const dayBonusPct = Number(rule.dayBonus[String(sc.weekday)] ?? 0);
    if (fu) {
      return {
        id: sc.id,
        bonus: (sc.profit * sc.share * (fu.effectivePct + dayBonusPct)) / 100,
        tierPct: fu.tierPct,
        basePct: fu.effectivePct,
        dayBonusPct,
        ruleId: rule.id,
      };
    }
    try {
      return computeMonth(rules, [sc], sc.usdRate).cashes[0];
    } catch {
      // kurs yo'q (so'm kassa, oylik pog'ona) - asosiy foiz
      return {
        id: sc.id,
        bonus: (sc.profit * sc.share * (rule.basePct + dayBonusPct)) / 100,
        tierPct: null,
        basePct: rule.basePct,
        dayBonusPct,
        ruleId: rule.id,
      };
    }
  }

  /* ============================ yopilgan oylar (T4) ============================ */

  private async closedMonths(
    months: string[],
  ): Promise<Map<string, ShareMonthRow>> {
    if (!months.length) return new Map();
    const rows = await this.monthRepo
      .createQueryBuilder('m')
      .where('m.month IN (:...months)', { months })
      .getMany();
    return new Map(rows.map((r) => [r.month, r]));
  }

  /** Oylarni yopish mumkin bo'lgan eng erta oy: login serveridan kelgan birinchi qoida oyi (eski davr yopilmaydi) */
  async closableFrom(): Promise<string | null> {
    const first = await this.ruleRepo.find({
      order: { effectiveFrom: 'ASC' },
      take: 1,
    });
    return first[0] ? monthOf(first[0].effectiveFrom) : null;
  }

  /** Oyni yopish: har xodimning yakuniy ulushi (hozirgi hisob bilan aynan bir xil) muzlatiladi */
  async closeMonth(month: string, by: string) {
    if (!MONTH_RE.test(month))
      throw new BadRequestException("oy noto'g'ri (YYYY-MM)");
    const current = monthOf(tashkentDate(new Date()));
    if (month >= current)
      throw new BadRequestException("Joriy yoki kelgusi oyni yopib bo'lmaydi");
    const from = await this.closableFrom();
    if (!from || month < from)
      throw new BadRequestException(
        "Bu oy yangi ulush qoidasidan oldin - yopilmaydi (eski hisob o'zgarmaydi)",
      );
    if (await this.monthRepo.findOne({ where: { month } }))
      throw new ConflictException('Oy allaqachon yopilgan');
    const cashes = await this.monthCashes(month);
    const rules = await this.rules();
    const needRate = rules.some((r) => r.tiers);
    const avgRate = needRate ? await this.monthAvgRate(month) : null;
    const byUser = new Map<number, Cash[]>();
    for (const c of cashes)
      for (const u of participantsOf(c))
        byUser.set(u, [...(byUser.get(u) ?? []), c]);
    const results: ShareMonthUser[] = [];
    for (const [userId, list] of byUser) {
      const items = list
        .map((c) => this.toShareCash(c, userId))
        .filter((x): x is ShareCash => !!x);
      const r = computeMonth(rules, items, avgRate);
      const profit = items.reduce((a, c) => a + c.profit * c.share, 0);
      const baseTotal = r.cashes.reduce(
        (a, b, i) => a + (items[i].profit * items[i].share * b.basePct) / 100,
        0,
      );
      results.push({
        userId,
        profit,
        usd: r.monthly?.usd ?? null,
        tierPct: r.monthly?.tierPct ?? null,
        // samarali foiz (bonus kunisiz) = asosiy qism / foyda
        effectivePct: profit
          ? (baseTotal / profit) * 100
          : ruleFor(rules, `${month}-01`).basePct,
        bonus: r.total,
        cashes: r.cashes.map((b, i) => ({
          id: b.id,
          bonus: b.bonus,
          profit: items[i].profit,
          share: items[i].share,
          day: items[i].day,
          basePct: b.basePct,
          dayBonusPct: b.dayBonusPct,
          ruleId: b.ruleId,
        })),
      });
    }
    results.sort((a, b) => a.userId - b.userId);
    const row = await this.monthRepo.save(
      this.monthRepo.create({
        month,
        closedBy: String(by || 'auto').slice(0, 120),
        avgRate: avgRate === null ? null : String(avgRate),
        results,
      }),
    );
    this.logger.log(
      `Ulush oyi yopildi: ${month} (${row.closedBy}), xodimlar: ${results.length}`,
    );
    return this.monthSummary(row);
  }

  private monthSummary(row: ShareMonthRow) {
    return {
      month: row.month,
      closedAt: row.closedAt,
      closedBy: row.closedBy,
      avgRate: row.avgRate === null ? null : Number(row.avgRate),
      employees: row.results.map((r) => ({
        userId: r.userId,
        profit: Math.round(r.profit),
        usd: r.usd === null ? null : Math.round(r.usd * 100) / 100,
        tierPct: r.tierPct,
        effectivePct: Math.round(r.effectivePct * 1000) / 1000,
        bonus: Math.round(r.bonus),
        cashCount: r.cashes.length,
      })),
      total: Math.round(row.results.reduce((a, r) => a + r.bonus, 0)),
    };
  }

  /** Avtomatik yopish: keyingi oyning 5-sanasidan boshlab (T4); server o'chiq qolgan oylar ham */
  async autoClose(today = tashkentDate(new Date())) {
    const closed = new Set(
      (await this.monthRepo.find({ select: { month: true } })).map(
        (m) => m.month,
      ),
    );
    const months = monthsToAutoClose(await this.closableFrom(), today, closed);
    for (const m of months) await this.closeMonth(m, 'auto');
    return months;
  }

  @Cron('10 0 * * *', { timeZone: 'Asia/Tashkent' })
  async autoCloseJob() {
    if (!scheduledJobsEnabled()) return; // test nusxa
    try {
      await this.autoClose();
      await this.syncEvents();
    } catch (error) {
      this.logger.error(`Ulush oyini avtomatik yopish: ${String(error)}`);
    }
  }

  /**
   * Yopilgan oylarda keyin o'zgargan kassalarni topish (muzlatilgan natija <-> joriy holat).
   * Har o'zgarish bir marta yoziladi (fingerprint); qayta saqlansa ham takrorlanmaydi.
   */
  async syncEvents() {
    const months = await this.monthRepo.find();
    const rules = await this.rules();
    let added = 0;
    for (const m of months) {
      const frozen = new Map<number, { profit: number; users: number[] }>();
      for (const r of m.results)
        for (const c of r.cashes) {
          const f = frozen.get(c.id) ?? { profit: c.profit, users: [] };
          f.users.push(r.userId);
          frozen.set(c.id, f);
        }
      const now = await this.monthCashes(m.month);
      const seen = new Set<number>();
      const write = async (e: Partial<ShareMonthEvent>) => {
        const res = await this.eventRepo
          .createQueryBuilder()
          .insert()
          .values(e)
          .orIgnore()
          .execute();
        added += res.identifiers.filter(Boolean).length;
      };
      for (const c of now) {
        seen.add(c.id);
        const users = participantsOf(c);
        const profit = getProfit(c);
        const f = frozen.get(c.id);
        const fp = fingerprintOf(profit, users);
        if (!f) {
          let bonus = 0;
          for (const u of users) {
            const sc = this.toShareCash(c, u);
            const fu = m.results.find((r) => r.userId === u);
            if (sc) bonus += this.lateBonus(rules, sc, fu).bonus;
          }
          await write({
            month: m.month,
            cashId: c.id,
            kind: 'added',
            fingerprint: fp,
            cashNo: c.cash_number ?? String(c.seq_no),
            userIds: users,
            profit: String(profit),
            frozenProfit: null,
            bonus: String(Math.round(bonus * 100) / 100),
          });
        } else if (fp !== fingerprintOf(f.profit, f.users)) {
          await write({
            month: m.month,
            cashId: c.id,
            kind: 'changed',
            fingerprint: fp,
            cashNo: c.cash_number ?? String(c.seq_no),
            userIds: users,
            profit: String(profit),
            frozenProfit: String(f.profit),
            bonus: null,
          });
        }
      }
      for (const [id, f] of frozen) {
        if (seen.has(id)) continue;
        const c = await this.cashRepo.findOne({ where: { id } });
        await write({
          month: m.month,
          cashId: id,
          kind: 'removed',
          fingerprint: `removed|${c?.status ?? 'yoq'}|${c?.isDeleted ? 'del' : ''}|${c ? tashkentDate(c.created_at) : ''}`,
          cashNo: c ? (c.cash_number ?? String(c.seq_no)) : null,
          userIds: f.users,
          profit: null,
          frozenProfit: String(f.profit),
          bonus: null,
        });
      }
    }
    return added;
  }

  /** Login serveri paneli uchun: qoidalar, yopilgan oylar, ogohlantirishlar (voqealar) */
  async status() {
    await this.syncEvents();
    const [rows, months, events, users] = await Promise.all([
      this.ruleRepo.find({ order: { effectiveFrom: 'ASC' } }),
      this.monthRepo.find({ order: { month: 'DESC' } }),
      this.eventRepo.find({
        order: { detectedAt: 'DESC', id: 'DESC' },
        take: 200,
      }),
      this.userRepo.find({
        select: { id: true, firstName: true, lastName: true, accountId: true },
      }),
    ]);
    const userOf = (id: number) => {
      const u = users.find((x) => x.id === id);
      return {
        userId: id,
        accountId: u?.accountId ?? null,
        name: u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '',
      };
    };
    return {
      managed: rows.length > 0,
      legacyPercent: await this.settings.getSharePercent(),
      rules: rows.map((r) => ({
        id: r.id,
        effectiveFrom: r.effectiveFrom,
        basePct: Number(r.basePct),
        dayBonus: r.dayBonus,
        tiers: r.tiers,
      })),
      closableFrom: await this.closableFrom(),
      months: months.map((m) => {
        const s = this.monthSummary(m);
        return {
          ...s,
          employees: s.employees.map((e) => ({ ...e, ...userOf(e.userId) })),
        };
      }),
      events: events.map((e) => ({
        id: e.id,
        month: e.month,
        monthName: monthName(e.month),
        kind: e.kind,
        cashId: e.cashId,
        cashNo: e.cashNo,
        employees: e.userIds.map(userOf),
        profit: e.profit === null ? null : Number(e.profit),
        frozenProfit: e.frozenProfit === null ? null : Number(e.frozenProfit),
        bonus: e.bonus === null ? null : Number(e.bonus),
        detectedAt: e.detectedAt,
      })),
    };
  }

  /* ============================ qoidalar (login serveridan) ============================ */

  /** Qoida tuzilishini tekshirish (login serveri ham tekshiradi; bu yerda - ikkinchi himoya) */
  static validateRule(x: unknown): ShareRule {
    const r = (x ?? {}) as Record<string, unknown>;
    const bad = (m: string): never => {
      throw new BadRequestException(`qoida: ${m}`);
    };
    const pct = (v: unknown, what: string) => {
      const n = Number(v);
      if (typeof v !== 'number' || !Number.isFinite(n) || n < 0 || n > 100)
        bad(`${what} 0..100 bo'lishi kerak`);
      return Math.round(n * 1000) / 1000;
    };
    const id =
      typeof r.id === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(r.id)
        ? r.id
        : bad('id');
    const effectiveFrom =
      typeof r.effectiveFrom === 'string' && DAY_RE.test(r.effectiveFrom)
        ? r.effectiveFrom
        : bad('effectiveFrom');
    const dayBonus: Record<string, number> = {};
    if (
      r.dayBonus !== undefined &&
      (typeof r.dayBonus !== 'object' ||
        r.dayBonus === null ||
        Array.isArray(r.dayBonus))
    )
      bad('dayBonus');
    for (const [k, v] of Object.entries(
      (r.dayBonus ?? {}) as Record<string, unknown>,
    )) {
      if (!/^[0-6]$/.test(k)) bad('dayBonus kuni 0..6');
      const p = pct(v, 'bonus kuni foizi');
      if (p) dayBonus[k] = p;
    }
    let tiers: ShareRule['tiers'] = null;
    if (r.tiers !== null && r.tiers !== undefined) {
      const t = r.tiers as Record<string, unknown>;
      if (t.basis !== 'monthly' && t.basis !== 'per_cash') bad('tiers.basis');
      if (t.method !== 'whole' && t.method !== 'marginal') bad('tiers.method');
      if (!Array.isArray(t.steps) || t.steps.length < 1 || t.steps.length > 20)
        bad('tiers.steps 1..20 ta');
      const steps: TierStep[] = (t.steps as Record<string, unknown>[]).map(
        (s) => ({
          upToUsd:
            s?.upToUsd === null
              ? null
              : typeof s?.upToUsd === 'number' &&
                  s.upToUsd > 0 &&
                  Number.isFinite(s.upToUsd)
                ? s.upToUsd
                : bad('upToUsd'),
          pct: pct(s?.pct, "pog'ona foizi"),
        }),
      );
      const nulls = steps.filter((s) => s.upToUsd === null).length;
      const caps = steps
        .map((s) => s.upToUsd)
        .filter((v): v is number => v !== null);
      if (nulls !== 1 || steps[steps.length - 1].upToUsd !== null)
        bad("oxirgi pog'ona cheksiz (upToUsd: null) bo'lishi kerak");
      if (caps.some((v, i) => i > 0 && v <= caps[i - 1]))
        bad("pog'ona chegaralari o'sib borishi kerak");
      tiers = {
        basis: t.basis as 'monthly' | 'per_cash',
        method: t.method as 'whole' | 'marginal',
        steps,
      };
    }
    return {
      id,
      effectiveFrom,
      basePct: pct(r.basePct, 'asosiy foiz'),
      dayBonus,
      tiers,
    };
  }

  /**
   * Login serveridan qoidalar ro'yxati (to'liq, versiyalar bilan). Bugundan (Toshkent) oldingi versiyalar
   * o'zgarmasligi shart (eski kassalar ulushi o'zgarmasin); yangi/o'zgargan versiya - faqat bugundan yoki keyin.
   */
  async receiveRules(list: unknown) {
    if (!Array.isArray(list) || list.length < 1 || list.length > 500)
      throw new BadRequestException('rules');
    const today = tashkentDate(new Date());
    const next = list.map((x) => ShareService.validateRule(x));
    if (new Set(next.map((r) => r.id)).size !== next.length)
      throw new BadRequestException('qoida id takrorlangan');
    if (new Set(next.map((r) => r.effectiveFrom)).size !== next.length)
      throw new BadRequestException('bir sanada ikki qoida');
    const old = await this.ruleRepo.find();
    const same = (a: ShareRule, b: ShareRuleRow) =>
      a.effectiveFrom === b.effectiveFrom &&
      a.basePct === Number(b.basePct) &&
      JSON.stringify(Object.entries(a.dayBonus).sort()) ===
        JSON.stringify(Object.entries(b.dayBonus ?? {}).sort()) &&
      JSON.stringify(a.tiers) === JSON.stringify(b.tiers ?? null);
    for (const o of old.filter((o) => o.effectiveFrom < today)) {
      const n = next.find((r) => r.id === o.id);
      if (!n || !same(n, o))
        throw new ConflictException(
          `Amal qilgan qoida (${o.effectiveFrom}) o'zgartirilmaydi`,
        );
    }
    for (const n of next) {
      const o = old.find((x) => x.id === n.id);
      if (n.effectiveFrom < today && !(o && same(n, o)))
        throw new BadRequestException(
          "Yangi qoida sanasi o'tmishda bo'lishi mumkin emas",
        );
    }
    await this.ruleRepo.manager.transaction(async (m) => {
      await m.createQueryBuilder().delete().from(ShareRuleRow).execute();
      for (const r of next)
        await m.insert(ShareRuleRow, {
          id: r.id,
          effectiveFrom: r.effectiveFrom,
          basePct: String(r.basePct),
          dayBonus: r.dayBonus,
          tiers: r.tiers,
        });
    });
    this.logger.log(
      `Ulush qoidalari login serveridan yangilandi: ${next.length} versiya`,
    );
    return { ok: true, count: next.length };
  }

  /**
   * Oldindan ko'rish: yangi qoida o'tgan oyga (yoki berilgan oyga) qo'llanganda har xodim ulushi - hozirgi bilan yonma-yon.
   * Hech narsa saqlanmaydi.
   */
  async preview(ruleInput: unknown, monthInput?: unknown) {
    const candidate = ShareService.validateRule({
      ...(ruleInput as object),
      id: 'preview',
      effectiveFrom: '2000-01-01',
    });
    const month =
      typeof monthInput === 'string' && MONTH_RE.test(monthInput)
        ? monthInput
        : prevMonth(monthOf(tashkentDate(new Date())));
    const cashes = await this.monthCashes(month);
    const rules = await this.rules();
    const needRate = !!candidate.tiers || rules.some((r) => r.tiers);
    const avgRate = needRate ? await this.monthAvgRate(month) : null;
    if (candidate.tiers && !avgRate)
      throw new BadRequestException(
        "Bu oy va oldingi 12 oyda dollar kassa yo'q - pog'ona uchun kurs topilmadi",
      );
    const current = await this.bonusesFor(cashes);
    const byUser = new Map<number, Cash[]>();
    for (const c of cashes)
      for (const u of participantsOf(c))
        byUser.set(u, [...(byUser.get(u) ?? []), c]);
    const users = await this.userRepo.find({
      select: { id: true, firstName: true, lastName: true, accountId: true },
    });
    const rows = [...byUser].map(([userId, list]) => {
      const items = list
        .map((c) => this.toShareCash(c, userId))
        .filter((x): x is ShareCash => !!x);
      const proposed = computeMonth([candidate], items, avgRate);
      const now = list.reduce(
        (a, c) => a + (ShareService.of(current, c.id, userId)?.bonus ?? 0),
        0,
      );
      const u = users.find((x) => x.id === userId);
      return {
        userId,
        accountId: u?.accountId ?? null,
        name: u ? `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() : '',
        cashCount: items.length,
        profit: Math.round(items.reduce((a, c) => a + c.profit * c.share, 0)),
        current: Math.round(now),
        proposed: Math.round(proposed.total),
        tierPct: proposed.monthly?.tierPct ?? null,
      };
    });
    rows.sort((a, b) => b.profit - a.profit || a.userId - b.userId);
    return {
      month,
      monthName: monthName(month),
      avgRate,
      employees: rows,
      total: {
        current: rows.reduce((a, r) => a + r.current, 0),
        proposed: rows.reduce((a, r) => a + r.proposed, 0),
      },
      bonusDays: Object.entries(candidate.dayBonus).map(([wd, p]) =>
        dayLabel(Number(wd), p),
      ),
    };
  }

  /** Bitta kassaning firmadan chiqadigan jami ulushi (ikkala ishtirokchi) */
  static total(map: Map<number, ParticipantBonus[]>, cashId: number): number {
    return (map.get(cashId) ?? []).reduce((a, b) => a + b.bonus, 0);
  }
  /** Bitta kassada bitta xodimning ulushi */
  static of(
    map: Map<number, ParticipantBonus[]>,
    cashId: number,
    userId: number,
  ): ParticipantBonus | undefined {
    return (map.get(cashId) ?? []).find((b) => b.userId === userId);
  }
}
