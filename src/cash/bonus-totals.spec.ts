import { bonusTotals } from './bonus-totals';

// 5.6a (egasi qarori 2026-11-29): xodim kartasi - Hisoblangan = Berilgan + Qoldiq
describe('bonusTotals', () => {
  it("uch raqam: hisoblangan = berilgan + qoldiq (aniq, so'mgacha)", () => {
    const r = bonusTotals([
      { bonus: 408000, bonusTaken: true },
      { bonus: 253600.4, bonusTaken: true },
      { bonus: 2109000.6, bonusTaken: false },
      { bonus: 357000.3, bonusTaken: false },
    ]);
    expect(r).toEqual({
      bonusPaid: 661600,
      bonusRemaining: 2466001,
      bonusAccrued: 3127601,
    });
    expect(r.bonusAccrued).toBe(r.bonusPaid + r.bonusRemaining);
  });
  it("hammasi berilgan yoki hech narsa yo'q", () => {
    expect(bonusTotals([{ bonus: 100, bonusTaken: true }])).toEqual({
      bonusPaid: 100,
      bonusRemaining: 0,
      bonusAccrued: 100,
    });
    expect(bonusTotals([])).toEqual({
      bonusPaid: 0,
      bonusRemaining: 0,
      bonusAccrued: 0,
    });
  });
  it("kasr qismlar yig'indisi yo'qolmaydi (avval yig'iladi, keyin yaxlitlanadi)", () => {
    const items = Array.from({ length: 10 }, () => ({
      bonus: 0.4,
      bonusTaken: false,
    }));
    expect(bonusTotals(items).bonusRemaining).toBe(4);
  });
});
