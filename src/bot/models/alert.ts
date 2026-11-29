import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
} from 'typeorm';

export type AlertKind = 'low_profit' | 'big_delete_cash' | 'big_delete_money';

/**
 * 5.6c: ogohlantirish. "Foyda juda kam" - filial admini va superadmin; "Katta summa o'chirildi" (kassa yoki bitta
 * to'lov) - superadmin. "Ko'rdim" ikkalasi uchun alohida (C3). Telegram (5.6d) - notified_at.
 * Mijoz telefoni va pasporti yozilmaydi.
 */
@Entity('alert')
@Index('UQ_alert_open_low_profit', ['cashId'], {
  unique: true,
  where: `kind = 'low_profit' AND resolved_at IS NULL`,
})
export class Alert {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 24 })
  kind!: AlertKind;

  @Column({ name: 'cash_id', type: 'int' })
  cashId!: number;

  // "№123" yoki "ID 00042" (kassa o'chirilsa ham ko'rinishi uchun)
  @Column({ name: 'cash_no', type: 'varchar', length: 64 })
  cashNo!: string;

  // low_profit: kassa tushumi; big_delete_cash: tushum; big_delete_money: to'lov (so'mda)
  @Column({ name: 'amount_uzs', type: 'numeric', precision: 18, scale: 2 })
  amountUzs!: string;

  @Column({
    name: 'profit_uzs',
    type: 'numeric',
    precision: 18,
    scale: 2,
    nullable: true,
  })
  profitUzs!: string | null;

  @Column({
    name: 'profit_pct',
    type: 'numeric',
    precision: 7,
    scale: 2,
    nullable: true,
  })
  profitPct!: string | null;

  // yaratilgan paytdagi chegara (foiz yoki so'm)
  @Column({ type: 'numeric', precision: 18, scale: 2 })
  threshold!: string;

  // kassa: { brutto, employee, destination }; to'lov: { amount, currency, rate, type }
  @Column({ type: 'jsonb', default: () => "'{}'" })
  snapshot!: Record<string, unknown>;

  // kassa egasi (xodim)
  @Column({ name: 'employee_id', type: 'int', nullable: true })
  employeeId!: number | null;

  // kim o'chirdi / saqladi
  @Column({ name: 'actor_id', type: 'int', nullable: true })
  actorId!: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  // low_profit o'zi yopiladi: tuzatildi / o'chirildi / bekor qilindi / ogohlantirish o'chirildi
  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt!: Date | null;

  @Column({
    name: 'resolved_reason',
    type: 'varchar',
    length: 32,
    nullable: true,
  })
  resolvedReason!: string | null;

  @Column({ name: 'seen_admin_by', type: 'int', nullable: true })
  seenAdminBy!: number | null;

  @Column({ name: 'seen_admin_at', type: 'timestamptz', nullable: true })
  seenAdminAt!: Date | null;

  // superadmin (login serveridagi username)
  @Column({
    name: 'seen_super_by',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  seenSuperBy!: string | null;

  @Column({ name: 'seen_super_at', type: 'timestamptz', nullable: true })
  seenSuperAt!: Date | null;

  // 5.6d: Telegram'ga yuborilgan vaqt
  @Column({ name: 'notified_at', type: 'timestamptz', nullable: true })
  notifiedAt!: Date | null;
}

/**
 * 5.6c: firma sozlamalari nusxasi (login serveridan, 5.6b). Bitta qator (id = 1).
 * alerts_from - "Foyda juda kam" shu vaqtdan keyin ochilgan yoki saqlangan kassalar uchun (C2): yangi kod
 * birinchi marta ishga tushgan vaqt.
 */
@Entity('alert_setting')
export class AlertSetting {
  @PrimaryColumn({ type: 'int' })
  id!: number;

  @Column({
    name: 'low_profit_pct',
    type: 'numeric',
    precision: 5,
    scale: 2,
    default: 3,
  })
  lowProfitPct!: string;

  @Column({ name: 'big_delete_uzs', type: 'bigint', default: 10000000 })
  bigDeleteUzs!: string;

  @Column({ name: 'low_profit_enabled', type: 'boolean', default: true })
  lowProfitEnabled!: boolean;

  @Column({ name: 'big_delete_enabled', type: 'boolean', default: true })
  bigDeleteEnabled!: boolean;

  @Column({ name: 'alerts_from', type: 'timestamptz' })
  alertsFrom!: Date;

  // login serveridan oxirgi kelgan vaqt (null - hali kelmagan, standart qiymatlar)
  @Column({ name: 'received_at', type: 'timestamptz', nullable: true })
  receivedAt!: Date | null;
}
