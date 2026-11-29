// 5.6a: Excel "Ulush hisobi" varag'i (xodimlar hisoboti, xlsx). Har kassa bo'yicha qanday foiz qo'llangani,
// bonus kuni, oy holati (yopilmagan / yakuniy / kechikkan) va jamlar. Hisob - ShareService (boshqa joylar bilan bir xil).
import type { Cash } from '../bot/models/cash';
import type { ParticipantBonus } from '../settings/share.service';
import { tashkentDate, tashkentWeekday } from '../common/date';
import { formatSeqNo, getProfit, hasContractNumber } from '../cash/cash.utils';
import { dayLabel } from '../cash/share-engine';

type Lang = 'uz' | 'ru';
const MONTHS: Record<Lang, string[]> = {
  uz: [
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
  ],
  ru: [
    'январь',
    'февраль',
    'март',
    'апрель',
    'май',
    'июнь',
    'июль',
    'август',
    'сентябрь',
    'октябрь',
    'ноябрь',
    'декабрь',
  ],
};
const DAYS_RU = [
  'Воскресенье',
  'Понедельник',
  'Вторник',
  'Среда',
  'Четверг',
  'Пятница',
  'Суббота',
];

const L = {
  uz: {
    sheet: 'Ulush hisobi',
    h: [
      'Xodim',
      'Oy',
      'Kassa',
      'Kassa sanasi',
      'Kun',
      'Kassa foydasi',
      'Xodimga',
      'Foiz',
      'Bonus kuni',
      "Ulush (so'm)",
      'Holat',
      'Ulush olindi',
    ],
    half: 'yarmi',
    whole: "to'liq",
    open: 'oy yopilmagan',
    final: 'yakuniy (oy yopilgan)',
    late: (m: string) => `kechikkan (${m} yopilgan)`,
    lateHead: "Yopilgandan keyin qo'shilgan",
    monthTotal: 'Oy jami',
    total: 'Jami',
    grand: 'Hammasi',
    yes: 'Ha',
    no: "Yo'q",
    noContract: 'Dogovor berilmagan',
    tier: (p: string) => `pog'ona ${p}`,
  },
  ru: {
    sheet: 'Расчёт доли',
    h: [
      'Сотрудник',
      'Месяц',
      'Касса',
      'Дата кассы',
      'День',
      'Прибыль кассы',
      'Сотруднику',
      'Процент',
      'Бонусный день',
      'Доля (сум)',
      'Статус',
      'Доля выдана',
    ],
    half: 'половина',
    whole: 'полностью',
    open: 'месяц не закрыт',
    final: 'итоговая (месяц закрыт)',
    late: (m: string) => `поздняя (${m} закрыт)`,
    lateHead: 'Добавлены после закрытия',
    monthTotal: 'Итого за месяц',
    total: 'Итого',
    grand: 'Всего',
    yes: 'Да',
    no: 'Нет',
    noContract: 'Договор не выдан',
    tier: (p: string) => `ступень ${p}`,
  },
};

const pct = (n: number) =>
  `${String(Math.round(n * 1000) / 1000).replace('.', ',')}%`;

export interface ShareSheet {
  name: string;
  columns: { header: string; key: string; width: number }[];
  rows: Record<string, string | number>[];
  /** Jamlar qatorlari (qalin) - 1 dan boshlab, sarlavha 1-qator */
  boldRows: number[];
  /** Butun "Hammasi" (Xodimlar varag'idagi ulushlar yig'indisi bilan teng) */
  total: number;
}

export function buildShareSheet(
  lang: Lang,
  cashes: Cash[],
  shares: Map<number, ParticipantBonus[]>,
  names: Map<number, string>,
): ShareSheet {
  const t = L[lang];
  const monthName = (m: string) =>
    `${MONTHS[lang][Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
  const day = (c: Cash, b: ParticipantBonus) => {
    const wd = tashkentWeekday(c.created_at);
    if (lang === 'uz') return dayLabel(wd, b.dayBonusPct);
    return b.dayBonusPct
      ? `${DAYS_RU[wd]} · +${pct(b.dayBonusPct)}`
      : DAYS_RU[wd];
  };
  const byId = new Map(cashes.map((c) => [c.id, c]));
  // xodim -> oy -> qatorlar
  const tree = new Map<
    number,
    Map<string, { c: Cash; b: ParticipantBonus }[]>
  >();
  for (const [cashId, list] of shares) {
    const c = byId.get(cashId);
    if (!c) continue;
    for (const b of list) {
      const months =
        tree.get(b.userId) ??
        new Map<string, { c: Cash; b: ParticipantBonus }[]>();
      months.set(b.month, [...(months.get(b.month) ?? []), { c, b }]);
      tree.set(b.userId, months);
    }
  }
  const rows: ShareSheet['rows'] = [];
  const boldRows: number[] = [];
  const push = (r: Record<string, string | number>, bold = false) => {
    rows.push(r);
    if (bold) boldRows.push(rows.length + 1);
  };
  const cashRow = (
    name: string,
    month: string,
    { c, b }: { c: Cash; b: ParticipantBonus },
  ) => {
    const share =
      c.additionalUser && c.additionalUser.id !== c.user?.id ? 0.5 : 1;
    push({
      name,
      month: monthName(month),
      cash: hasContractNumber(c.cash_number)
        ? `№${c.cash_number.trim()}`
        : `${formatSeqNo(c.seq_no)} (${t.noContract})`,
      date: tashkentDate(c.created_at),
      day: day(c, b),
      profit: getProfit(c),
      part: share === 1 ? t.whole : t.half,
      pct:
        b.tierPct !== null
          ? `${pct(b.basePct)} (${t.tier(pct(b.tierPct))})`
          : pct(b.basePct),
      dayPct: b.dayBonusPct ? `+${pct(b.dayBonusPct)}` : '',
      bonus: b.bonus,
      state: b.late
        ? t.late(MONTHS[lang][Number(month.slice(5, 7)) - 1])
        : b.closed
          ? t.final
          : t.open,
      taken: c.is_bonus_taken ? t.yes : t.no,
    });
  };
  let grand = 0;
  const users = [...tree.keys()].sort(
    (a, b) => (names.get(a) ?? '').localeCompare(names.get(b) ?? '') || a - b,
  );
  for (const u of users) {
    const name = names.get(u) || `#${u}`;
    let userTotal = 0;
    for (const month of [...tree.get(u)!.keys()].sort()) {
      const items = tree
        .get(u)!
        .get(month)!
        .sort(
          (x, y) =>
            x.c.created_at.getTime() - y.c.created_at.getTime() ||
            x.c.id - y.c.id,
        );
      const normal = items.filter((x) => !x.b.late);
      const late = items.filter((x) => x.b.late);
      for (const x of normal) cashRow(name, month, x);
      const monthSum = normal.reduce((a, x) => a + x.b.bonus, 0);
      push(
        {
          name,
          month: monthName(month),
          cash: t.monthTotal,
          bonus: Math.round(monthSum),
        },
        true,
      );
      if (late.length) {
        push({ name, month: monthName(month), cash: t.lateHead });
        for (const x of late) cashRow(name, month, x);
      }
      userTotal += items.reduce((a, x) => a + x.b.bonus, 0);
    }
    push(
      { name, cash: `${t.total}: ${name}`, bonus: Math.round(userTotal) },
      true,
    );
    grand += userTotal;
  }
  push({ cash: t.grand, bonus: Math.round(grand) }, true);
  const keys = [
    'name',
    'month',
    'cash',
    'date',
    'day',
    'profit',
    'part',
    'pct',
    'dayPct',
    'bonus',
    'state',
    'taken',
  ];
  const widths = [24, 16, 26, 12, 18, 16, 12, 22, 12, 16, 28, 12];
  return {
    name: t.sheet,
    columns: keys.map((key, i) => ({ header: t.h[i], key, width: widths[i] })),
    rows,
    boldRows,
    total: Math.round(grand),
  };
}
