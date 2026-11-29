import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
} from 'typeorm';

/** Yopilgan oydagi bitta xodimning yakuniy natijasi (share_month.results ichida) */
export interface ShareMonthUser {
  userId: number;
  profit: number; // xodimga tegishli foyda (qo'shimcha xodimda yarmi)
  usd: number | null; // oylik pog'onada: dollar
  tierPct: number | null; // oylik pog'onada: pog'ona foizi
  effectivePct: number; // samarali foiz (bonus kunisiz) - kechikkan kassa shu foiz bilan hisoblanadi
  bonus: number; // jami ulush (so'm, yaxlitlanmagan)
  cashes: {
    id: number;
    bonus: number;
    profit: number; // butun kassa foydasi (yopilgan paytdagi)
    share: number; // 1 yoki 0.5
    day: string;
    basePct: number;
    dayBonusPct: number;
    ruleId: string;
  }[];
}

/**
 * 5.6a (T4): yopilgan oy - xodimlar ulushi yakuniy. Keyingi oyning 5-sanasida avtomatik yoki superadmin
 * "Oyni yopish" bilan. Yopilgandan keyin kassa o'zgarsa ham bu natija o'zgarmaydi (share_month_event).
 */
@Entity('share_month')
export class ShareMonthRow {
  @PrimaryColumn({ type: 'varchar', length: 7 })
  month!: string; // YYYY-MM (Toshkent)

  @CreateDateColumn({ name: 'closed_at', type: 'timestamptz' })
  closedAt!: Date;

  // 'auto' yoki superadmin (login serveridagi akkaunt nomi)
  @Column({ name: 'closed_by', type: 'varchar', length: 120 })
  closedBy!: string;

  @Column({
    name: 'avg_rate',
    type: 'numeric',
    precision: 14,
    scale: 4,
    nullable: true,
  })
  avgRate!: string | null;

  @Column({ type: 'jsonb' })
  results!: ShareMonthUser[];
}

/**
 * 5.6a: yopilgan oyda keyin o'zgargan kassa (qo'shildi / o'zgardi / chiqib ketdi). Yakuniy ulush o'zgarmaydi;
 * kechikkan kassa ulushi alohida (oyning samarali foizi + kun bonusi). Panelda ogohlantirish, jurnal.
 * Yozuv muzlatilgan natijani joriy holat bilan solishtirib topiladi (sana o'zgarishi ham qochmaydi).
 */
@Entity('share_month_event')
@Index(['month', 'cashId', 'fingerprint'], { unique: true })
export class ShareMonthEvent {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 7 })
  month!: string;

  @Column({ name: 'cash_id', type: 'int' })
  cashId!: number;

  // added - yopilgandan keyin qo'shilgan (yoki sanasi shu oyga o'tgan); changed - foyda/xodim o'zgardi;
  // removed - o'chirildi, bekor qilindi yoki sanasi boshqa oyga o'tdi
  @Column({ type: 'varchar', length: 16 })
  kind!: 'added' | 'changed' | 'removed';

  // holat izi (foyda + xodimlar): bir xil o'zgarish ikki marta yozilmaydi
  @Column({ type: 'varchar', length: 200 })
  fingerprint!: string;

  @Column({ name: 'cash_no', type: 'varchar', length: 64, nullable: true })
  cashNo!: string | null;

  @Column({ name: 'user_ids', type: 'jsonb', default: () => "'[]'" })
  userIds!: number[];

  @Column({ type: 'numeric', precision: 16, scale: 2, nullable: true })
  profit!: string | null; // joriy foyda (removed - yopilgandagi)

  @Column({
    name: 'frozen_profit',
    type: 'numeric',
    precision: 16,
    scale: 2,
    nullable: true,
  })
  frozenProfit!: string | null;

  @Column({ type: 'numeric', precision: 16, scale: 2, nullable: true })
  bonus!: string | null; // added: kechikkan kassa ulushi (jami, ikkala xodim)

  @CreateDateColumn({ name: 'detected_at', type: 'timestamptz' })
  detectedAt!: Date;
}
