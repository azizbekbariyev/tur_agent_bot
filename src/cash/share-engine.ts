/**
 * 5.6a: xodim ulushi - bonus foizlari tizimi (egasining qarorlari 2026-11-23).
 * Toza hisob moduli: bazaga ham, Nest'ga ham bog'liq emas (testlar shu yerda).
 *
 * Qoida (firma superadmini sozlaydi, versiyalanadi, "qaysi sanadan"):
 *  - basePct: asosiy foiz (oddiy kunlar);
 *  - dayBonus: hafta kuni -> QO'SHIMCHA foiz (0 = yakshanba ... 6 = shanba); asosiy yoki pog'ona foiziga qo'shiladi;
 *  - tiers (ixtiyoriy): dollardagi pog'onalar; asos - oylik jami yoki har bir tur; usul - butun summaga yoki bo'laklab.
 * Qo'shimcha xodim bo'lsa ulush ikkalasiga yarmidan (qaror B): share = 0.5 (eski ma'lumotda o'zi bo'lsa 1).
 * Pog'ona uchun dollar: dollar kassada (har bir tur) - kassaning o'z kursi; qolganida - filialning oy o'rtacha kursi.
 * Qo'shimcha xodimli turda (har bir tur) pog'ona butun tur foydasidan aniqlanadi, keyin ulushi olinadi.
 */

export type TierBasis = 'monthly' | 'per_cash';
export type TierMethod = 'whole' | 'marginal';
export interface TierStep {
  upToUsd: number | null; // null - oxirgi (cheksiz) pog'ona
  pct: number;
}
export interface ShareRule {
  id: string;
  effectiveFrom: string; // YYYY-MM-DD (Toshkent)
  basePct: number;
  dayBonus: Record<string, number>; // { "5": 5 } - juma +5%
  tiers: { basis: TierBasis; method: TierMethod; steps: TierStep[] } | null;
}

/** Hisob uchun bitta kassa (bitta xodim nuqtai nazaridan) */
export interface ShareCash {
  id: number;
  day: string; // "Kassa sanasi" (Toshkent), YYYY-MM-DD
  weekday: number; // 0..6
  profit: number; // butun kassa foydasi (so'm, getProfit - mingtagacha yaxlitlangan)
  share: number; // xodimning ulushi: 1 yoki 0.5 (qo'shimcha xodim)
  usdRate: number | null; // kassa dollarda bo'lsa uning kursi
}

export interface CashBonus {
  id: number;
  bonus: number; // so'm (yaxlitlanmagan)
  tierPct: number | null; // pog'ona foizi (pog'onasiz - null)
  basePct: number; // asosiy yoki pog'ona (samarali) foizi
  dayBonusPct: number; // shu kun qo'shimchasi
  ruleId: string;
}

export interface MonthResult {
  cashes: CashBonus[];
  total: number;
  // oylik pog'onada: foyda (xodimga tegishli), o'rtacha kurs, dollar, pog'ona
  monthly?: {
    profit: number;
    avgRate: number | null;
    usd: number | null;
    tierPct: number;
    method: TierMethod;
  };
}

const WEEKDAYS = [
  'Yakshanba',
  'Dushanba',
  'Seshanba',
  'Chorshanba',
  'Payshanba',
  'Juma',
  'Shanba',
];
export const weekdayName = (wd: number) => WEEKDAYS[wd] ?? '';
/** "Juma · +5%" - kassa ro'yxati, karta, Excel uchun */
export const dayLabel = (wd: number, bonusPct: number) =>
  bonusPct ? `${weekdayName(wd)} · +${fmtPct(bonusPct)}%` : weekdayName(wd);
const fmtPct = (n: number) =>
  String(Math.round(n * 100) / 100).replace('.', ',');

/** Sana uchun amaldagi qoida: effectiveFrom <= day bo'lgan eng oxirgisi */
export function ruleFor(rules: ShareRule[], day: string): ShareRule {
  const sorted = [...rules].sort((a, b) =>
    a.effectiveFrom.localeCompare(b.effectiveFrom),
  );
  let found = sorted[0];
  for (const r of sorted) if (r.effectiveFrom <= day) found = r;
  if (!found) throw new Error("Ulush qoidasi yo'q");
  return found;
}

const sortedSteps = (steps: TierStep[]) =>
  [...steps].sort((a, b) => (a.upToUsd ?? Infinity) - (b.upToUsd ?? Infinity));

/** Butun summaga: summa tushgan pog'ona foizi */
export function tierPctFor(steps: TierStep[], usd: number): number {
  const s = sortedSteps(steps);
  for (const st of s)
    if (st.upToUsd === null || usd <= st.upToUsd) return st.pct;
  return s[s.length - 1].pct;
}

/** Bo'laklab: har bo'lak o'z foizi bilan (so'mda; chegaralar = dollar x kurs) */
export function marginalAmount(
  steps: TierStep[],
  amountUzs: number,
  rate: number,
): number {
  if (amountUzs <= 0) return (amountUzs * sortedSteps(steps)[0].pct) / 100;
  let prev = 0;
  let total = 0;
  for (const st of sortedSteps(steps)) {
    const cap = st.upToUsd === null ? Infinity : st.upToUsd * rate;
    const slice = Math.max(0, Math.min(amountUzs, cap) - prev);
    total += (slice * st.pct) / 100;
    prev = cap;
    if (amountUzs <= cap) break;
  }
  return total;
}

/**
 * Bitta xodimning bitta oydagi kassalari (bitta filial; qaror T5). Barcha kassalar shu oyga tegishli bo'lishi kerak.
 * monthAvgRate - filialning shu oy dollar kassalari kurslarining o'rta arifmetigi (yo'q bo'lsa oldingi oy).
 */
export function computeMonth(
  rules: ShareRule[],
  cashes: ShareCash[],
  monthAvgRate: number | null,
): MonthResult {
  const out: CashBonus[] = [];
  // Oylik pog'ona qaysi qoida bo'yicha: oy ichida qoida o'zgarsa ham har kassa o'z sanasidagi qoidaga bo'ysunadi;
  // oylik pog'onali qoidaga tegishli kassalar bitta guruh bo'lib hisoblanadi.
  const monthlyGroups = new Map<
    string,
    { rule: ShareRule; items: ShareCash[] }
  >();
  for (const c of cashes) {
    const rule = ruleFor(rules, c.day);
    const dayBonusPct = Number(rule.dayBonus[String(c.weekday)] ?? 0);
    const dayPart = (c.profit * c.share * dayBonusPct) / 100;
    if (!rule.tiers) {
      out.push({
        id: c.id,
        bonus: (c.profit * c.share * rule.basePct) / 100 + dayPart,
        tierPct: null,
        basePct: rule.basePct,
        dayBonusPct,
        ruleId: rule.id,
      });
      continue;
    }
    if (rule.tiers.basis === 'per_cash') {
      const rate = c.usdRate || monthAvgRate;
      if (!rate) throw new Error("Pog'ona uchun dollar kursi yo'q");
      const usd = c.profit / rate; // butun tur foydasi (qaror T2)
      let base: number;
      let tierPct: number;
      if (rule.tiers.method === 'whole') {
        tierPct = tierPctFor(rule.tiers.steps, usd);
        base = (c.profit * tierPct) / 100;
      } else {
        base = marginalAmount(rule.tiers.steps, c.profit, rate);
        tierPct = c.profit
          ? (base / c.profit) * 100
          : tierPctFor(rule.tiers.steps, usd);
      }
      out.push({
        id: c.id,
        bonus: base * c.share + dayPart,
        tierPct: tierPctFor(rule.tiers.steps, usd),
        basePct: tierPct,
        dayBonusPct,
        ruleId: rule.id,
      });
      continue;
    }
    const g = monthlyGroups.get(rule.id) ?? { rule, items: [] };
    g.items.push(c);
    monthlyGroups.set(rule.id, g);
  }
  let monthly: MonthResult['monthly'];
  for (const { rule, items } of monthlyGroups.values()) {
    const tiers = rule.tiers!;
    const profit = items.reduce((a, c) => a + c.profit * c.share, 0);
    if (!monthAvgRate) throw new Error("Pog'ona uchun dollar kursi yo'q");
    const usd = profit / monthAvgRate;
    const tierPct = tierPctFor(tiers.steps, usd);
    const baseTotal =
      tiers.method === 'whole'
        ? (profit * tierPct) / 100
        : marginalAmount(tiers.steps, profit, monthAvgRate);
    const effective = profit ? (baseTotal / profit) * 100 : tierPct; // samarali foiz - kassalarga taqsimlash uchun
    for (const c of items) {
      const dayBonusPct = Number(rule.dayBonus[String(c.weekday)] ?? 0);
      out.push({
        id: c.id,
        bonus:
          (c.profit * c.share * effective) / 100 +
          (c.profit * c.share * dayBonusPct) / 100,
        tierPct,
        basePct: effective,
        dayBonusPct,
        ruleId: rule.id,
      });
    }
    monthly = {
      profit,
      avgRate: monthAvgRate,
      usd,
      tierPct,
      method: tiers.method,
    };
  }
  const order = new Map(cashes.map((c, i) => [c.id, i]));
  out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return {
    cashes: out,
    total: out.reduce((a, x) => a + x.bonus, 0),
    ...(monthly ? { monthly } : {}),
  };
}

/** Oy o'rtacha kursi: dollar kassalari kurslarining o'rta arifmetigi; yo'q bo'lsa - null (chaqiruvchi oldingi oyni oladi) */
export function averageRate(rates: number[]): number | null {
  const r = rates.filter((x) => Number.isFinite(x) && x > 0);
  return r.length ? r.reduce((a, b) => a + b, 0) / r.length : null;
}

const addMonth = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};
/**
 * Avtomatik yopiladigan oylar (T4): keyingi oyning 5-sanasidan boshlab; from - birinchi yangi qoida oyi;
 * server o'chiq qolgan bo'lsa ham o'tkazib yuborilgan oylar ketma-ket yopiladi.
 */
export function monthsToAutoClose(
  from: string | null,
  today: string,
  closed: Set<string>,
): string[] {
  if (!from) return [];
  const current = today.slice(0, 7);
  const last = addMonth(current, Number(today.slice(8, 10)) >= 5 ? -1 : -2);
  const out: string[] = [];
  for (let m = from; m <= last; m = addMonth(m, 1))
    if (!closed.has(m)) out.push(m);
  return out;
}
