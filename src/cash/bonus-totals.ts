// 5.6a (egasi qarori 2026-11-29): xodim kartasidagi bonus - Hisoblangan = Berilgan + Qoldiq
/** Xodim bonusi: berilgan va qoldiq alohida yaxlitlanadi, hisoblangan - ularning yig'indisi */
export function bonusTotals(items: { bonus: number; bonusTaken: boolean }[]) {
  const sum = (taken: boolean) =>
    Math.round(
      items
        .filter((i) => i.bonusTaken === taken)
        .reduce((s, i) => s + (Number(i.bonus) || 0), 0),
    );
  const bonusPaid = sum(true);
  const bonusRemaining = sum(false);
  return {
    bonusAccrued: bonusPaid + bonusRemaining,
    bonusPaid,
    bonusRemaining,
  };
}
