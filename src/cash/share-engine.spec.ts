import { Cash } from 'src/bot/models/cash';
import { getPersonalShare } from './cash.utils';
import { tashkentWeekday } from '../common/date';
import {
  averageRate,
  computeMonth,
  dayLabel,
  marginalAmount,
  ruleFor,
  tierPctFor,
  type ShareCash,
  type ShareRule,
  monthsToAutoClose,
} from './share-engine';

const KAKOS: ShareRule = {
  id: 'v1',
  effectiveFrom: '2000-01-01',
  basePct: 20,
  dayBonus: { '5': 5 },
  tiers: null,
};
const STEPS = [
  { upToUsd: 1000, pct: 10 },
  { upToUsd: 2000, pct: 20 },
  { upToUsd: null, pct: 30 },
];
// Egasining misoli: dekabr, 4 kassa; K4 qo'shimcha xodim bilan (yarmi)
const DEC: ShareCash[] = [
  {
    id: 1,
    day: '2026-12-07',
    weekday: 1,
    profit: 3_600_000,
    share: 1,
    usdRate: 12_000,
  },
  {
    id: 2,
    day: '2026-12-11',
    weekday: 5,
    profit: 9_520_000,
    share: 1,
    usdRate: 11_900,
  },
  {
    id: 3,
    day: '2026-12-09',
    weekday: 3,
    profit: 10_800_000,
    share: 1,
    usdRate: null,
  },
  {
    id: 4,
    day: '2026-12-10',
    weekday: 4,
    profit: 12_100_000,
    share: 0.5,
    usdRate: 12_100,
  },
];
const AVG = averageRate([12_000, 11_900, 12_100])!;
const rule = (tiers: ShareRule['tiers']): ShareRule[] => [{ ...KAKOS, tiers }];
const r = (n: number) => Math.round(n);

describe('5.6a bonus foizlari tizimi', () => {
  it("oy o'rtacha kursi: faqat dollar kassalari", () => {
    expect(AVG).toBe(12_000);
    expect(averageRate([])).toBeNull();
  });

  it('hozirgi qoida (20%, juma +5%) = 6 470 000', () => {
    expect(r(computeMonth([KAKOS], DEC, AVG).total)).toBe(6_470_000);
  });

  it('A: oylik, butun summaga ($2 497,5 -> 30%) + juma = 9 467 000', () => {
    const m = computeMonth(
      rule({ basis: 'monthly', method: 'whole', steps: STEPS }),
      DEC,
      AVG,
    );
    expect(m.monthly?.usd).toBeCloseTo(2497.5, 5);
    expect(m.monthly?.tierPct).toBe(30);
    expect(r(m.total)).toBe(9_467_000);
    expect(m.cashes.find((c) => c.id === 2)?.dayBonusPct).toBe(5);
  });

  it("B: oylik, bo'laklab = 5 867 000", () => {
    expect(
      r(
        computeMonth(
          rule({ basis: 'monthly', method: 'marginal', steps: STEPS }),
          DEC,
          AVG,
        ).total,
      ),
    ).toBe(5_867_000);
  });

  it("C: har bir tur, butun summaga = 3 473 000 (dollar kassa - o'z kursi, so'm kassa - o'rtacha)", () => {
    const m = computeMonth(
      rule({ basis: 'per_cash', method: 'whole', steps: STEPS }),
      DEC,
      AVG,
    );
    expect(m.cashes.map((c) => r(c.bonus))).toEqual([
      360_000, 1_428_000, 1_080_000, 605_000,
    ]);
    expect(r(m.total)).toBe(3_473_000);
  });

  it("egasining misoli: $2 500 - butun summaga $750, bo'laklab $450", () => {
    expect((2500 * tierPctFor(STEPS, 2500)) / 100).toBe(750);
    expect(marginalAmount(STEPS, 2500, 1)).toBe(450);
  });

  it("bir nechta bonus kuni: juma +5%, yakshanba +10%; pog'ona foiziga qo'shiladi", () => {
    const rules: ShareRule[] = [
      {
        ...KAKOS,
        dayBonus: { '5': 5, '0': 10 },
        tiers: { basis: 'per_cash', method: 'whole', steps: STEPS },
      },
    ];
    const sun: ShareCash = {
      id: 9,
      day: '2026-12-13',
      weekday: 0,
      profit: 30_000_000,
      share: 1,
      usdRate: 12_000,
    }; // $2 500 -> 30%
    const c = computeMonth(rules, [sun], 12_000).cashes[0];
    expect(c.basePct).toBe(30);
    expect(c.dayBonusPct).toBe(10);
    expect(r(c.bonus)).toBe(12_000_000); // 40%
    expect(dayLabel(0, 10)).toBe('Yakshanba · +10%');
    expect(dayLabel(3, 0)).toBe('Chorshanba');
  });

  it('qoida versiyasi: faqat "qaysi sanadan" keyingi kassalarga', () => {
    const rules: ShareRule[] = [
      KAKOS,
      {
        id: 'v2',
        effectiveFrom: '2026-12-10',
        basePct: 30,
        dayBonus: {},
        tiers: null,
      },
    ];
    expect(ruleFor(rules, '2026-12-09').id).toBe('v1');
    expect(ruleFor(rules, '2026-12-10').id).toBe('v2');
    const m = computeMonth(rules, DEC, AVG);
    expect(m.cashes.map((c) => c.ruleId)).toEqual(['v1', 'v2', 'v1', 'v2']);
  });

  it("boshlang'ich KAKOS qoidasi eski formula bilan so'mma-so'm teng (barcha hafta kunlari, yolg'iz/qo'shimcha xodim)", () => {
    const owner = { id: 1 };
    const extra = { id: 2 };
    let n = 0;
    for (let d = 1; d <= 28; d++) {
      for (const profit of [1_000, 437_000, 5_000_000, 12_345_000, -250_000]) {
        for (const shared of [false, true]) {
          const created = new Date(Date.UTC(2026, 10, d, 7));
          const cash = {
            created_at: created,
            brutto: {
              amount: profit + 10_000_000,
              currency: 'UZS',
              currency_amount: 1,
            },
            netto: 10_000_000,
            user: owner,
            additionalUser: shared ? extra : null,
          } as unknown as Cash;
          const sc: ShareCash = {
            id: ++n,
            day: created.toISOString().slice(0, 10),
            weekday: tashkentWeekday(created),
            profit,
            share: shared ? 0.5 : 1,
            usdRate: null,
          };
          const engine = computeMonth([KAKOS], [sc], null).cashes[0].bonus;
          expect(engine).toBeCloseTo(getPersonalShare(cash, owner.id, 20), 6);
        }
      }
    }
    expect(n).toBe(280);
  });
});

describe('Oyni avtomatik yopish (T4: keyingi oyning 5-sanasi)', () => {
  const none = new Set<string>();
  it("qoida yo'q - hech narsa yopilmaydi", () => {
    expect(monthsToAutoClose(null, '2026-12-10', none)).toEqual([]);
  });
  it('4-dekabr - noyabr hali ochiq; 5-dekabr - noyabr yopiladi', () => {
    expect(monthsToAutoClose('2026-11', '2026-12-04', none)).toEqual([]);
    expect(monthsToAutoClose('2026-11', '2026-12-05', none)).toEqual([
      '2026-11',
    ]);
  });
  it("o'tkazib yuborilgan oylar ketma-ket, yopilganlari tashlab, yil almashishi bilan", () => {
    expect(
      monthsToAutoClose('2026-11', '2027-02-05', new Set(['2026-12'])),
    ).toEqual(['2026-11', '2027-01']);
  });
  it('qoida oyidan oldingi oylar yopilmaydi', () => {
    expect(monthsToAutoClose('2026-12', '2026-12-20', none)).toEqual([]);
  });
});
