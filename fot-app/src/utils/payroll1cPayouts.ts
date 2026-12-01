/**
 * «Перечислено (1С)» (миграция 328): суммы ведомостей выплаты по месяцам начисления. Сложение — в копейках. В «Расчётах» —
 * «Выплаты на карту (1С)» и «Остаток к выплате»; в «К выплате» карточки (из «Оплачено») не участвует.
 */
import type { IEmployeePayout1c } from '../services/payroll1cPayoutsService';

const toCents = (amount: string): number => Math.round(Number(amount) * 100);

/** Месяц начисления → перечислено (рубли) и ведомости месяца (порядок сервера: по дате и номеру). */
export interface IPayoutMonth {
  total: number;
  documents: IEmployeePayout1c[];
}

export const payoutsByMonth = (rows: readonly IEmployeePayout1c[]): Map<string, IPayoutMonth> => {
  const cents = new Map<string, number>();
  const documents = new Map<string, IEmployeePayout1c[]>();
  for (const row of rows) {
    const value = toCents(row.amount);
    if (!Number.isFinite(value)) continue;
    cents.set(row.month, (cents.get(row.month) ?? 0) + value);
    documents.set(row.month, [...(documents.get(row.month) ?? []), row]);
  }
  return new Map([...cents].map(([month, sum]) => [month, { total: sum / 100, documents: documents.get(month) ?? [] }]));
};

/** Перечислено за месяцы (рубли); null — перечислений нет ни за один («—»). */
export const payoutsTotal = (byMonth: ReadonlyMap<string, IPayoutMonth>, months: readonly string[]): number | null => {
  let sum: number | null = null;
  for (const month of months) {
    const entry = byMonth.get(month);
    if (entry) sum = (sum ?? 0) + Math.round(entry.total * 100);
  }
  return sum === null ? null : sum / 100;
};
