import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * 5.6a: xodim ulushi qoidasi (bonus foizlari tizimi) - login serveridan (firma superadmini) keladi.
 * Versiyalar o'chirilmaydi; kassa sanasida amal qilgan versiya qo'llanadi. Jadval bo'sh bo'lsa -
 * filial sozlamasidagi foiz (eski qoida) ishlaydi.
 */
@Entity('share_rule')
export class ShareRuleRow {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id!: string;

  // "Qaysi sanadan" (Toshkent, YYYY-MM-DD)
  @Column({ name: 'effective_from', type: 'varchar', length: 10 })
  effectiveFrom!: string;

  @Column({ name: 'base_pct', type: 'numeric', precision: 6, scale: 3 })
  basePct!: string;

  // { "5": 5 } - hafta kuni (0 = yakshanba) -> qo'shimcha foiz
  @Column({ name: 'day_bonus', type: 'jsonb', default: () => "'{}'" })
  dayBonus!: Record<string, number>;

  // { basis, method, steps: [{ upToUsd, pct }] } yoki null
  @Column({ type: 'jsonb', nullable: true })
  tiers!: {
    basis: 'monthly' | 'per_cash';
    method: 'whole' | 'marginal';
    steps: { upToUsd: number | null; pct: number }[];
  } | null;

  @CreateDateColumn({ name: 'received_at', type: 'timestamptz' })
  receivedAt!: Date;
}
