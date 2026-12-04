import type { IEmployeePayslipLine } from '../services/employeePayslipService';
import type { PayrollCalcLineCode } from '../services/payrollService';
import { pluralDays } from './dateCompact';
import { calcLineFormula } from './payrollCalc';
import { PAYROLL_PAID_GROUPS } from './payrollPaid';

/** Подписи статей — те же, что в карточке «Зарплаты»; доля бригады — своя. */
const ITEM_LABELS = new Map<string, string>(
  PAYROLL_PAID_GROUPS.flatMap(group => group.items.map(item => [item.code as string, item.label] as const)),
);

/** Подпись строки листка: готовая с сервера (вид удержания) или по коду статьи. */
export const payslipLineLabel = (line: Pick<IEmployeePayslipLine, 'code' | 'name'>): string => {
  if (line.name) return line.name;
  if (line.code === 'brigade') return 'Выработка бригады';
  return (line.code && ITEM_LABELS.get(line.code)) ?? line.code ?? '';
};

/** «182730.00» → «182 730,00». */
export const formatPayslipAmount = (amount: string): string => Number(amount).toLocaleString('ru-RU', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Оклад/ставка без копеек, если их нет: «180 000», «730,5». */
export const formatPayslipRate = (amount: string): string => Number(amount).toLocaleString('ru-RU', {
  maximumFractionDigits: 4,
});

/**
 * Остаток отпуска в ЛК — целыми днями, дробь отбрасывается (к нулю): «15.62» → «15», «16.00» → «16», «-3.40» → «-3».
 * В расчётах остаток — в сотых дня; округляется только показ.
 */
export const formatVacationDays = (days: string): string => {
  const whole = Math.trunc(Math.round(Number(days) * 100) / 100);
  return (whole === 0 ? 0 : whole).toLocaleString('ru-RU');
};

const PATRONYMIC_TAILS = new Set(['угли', 'оглы', 'огли', 'улы', 'уулу', 'кызы', 'кизи', 'гызы']);

/** ФИО в шапке листка: «Есенов Максим Николаевич» → «Есенов М.Н.»; «угли»/«кызы» не берутся. */
export const payslipShortName = (fullName: string): string => {
  const [last = '', ...rest] = fullName.trim().split(/\s+/).filter(Boolean);
  const initials = rest
    .filter(part => !PATRONYMIC_TAILS.has(part.toLowerCase()))
    .slice(0, 2)
    .map(part => `${part[0].toUpperCase()}.`)
    .join('');
  return initials ? `${last} ${initials}` : last;
};

/** «Начислено за 21 день». */
export const accruedTitle = (worked: { workday: number; dayoff: number } | null): string => {
  if (!worked) return 'Начислено';
  const total = worked.workday + worked.dayoff;
  return `Начислено за ${total} ${pluralDays(total)}`;
};

const CALC_LINE_CODES = new Set<string>([
  'contract', 'brigade', 'bonus', 'supplement', 'overtime', 'travel', 'housing', 'vacation', 'sick_leave',
  'vacation_compensation', 'severance',
] satisfies PayrollCalcLineCode[]);

const isCalcLineCode = (code: string | null): code is PayrollCalcLineCode => code !== null && CALC_LINE_CODES.has(code);

/**
 * Расшифровка строки листка — как в окне «Расчётов»: «оклад 180 000,00 × 22 / 22 дн.», «ставка 2 730,00 × 22 / 22 дн.».
 * Только у строк расчёта (у них есть части); у статей прошлых месяцев и удержаний — пусто.
 */
export const payslipLineFormula = (line: IEmployeePayslipLine): string[] => {
  if (!line.parts || !isCalcLineCode(line.code)) return [];
  return calcLineFormula({
    code: line.code,
    amount: line.amount,
    days: line.days,
    filled_dayoffs: line.filled_dayoffs,
    parts: line.parts,
  });
};

const viewedFormatter = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** Время просмотра по Москве: «2026-12-03T11:05:07Z» → «03.12.2026 в 14:05»; не разобралось — null. */
export const formatPayslipViewedAt = (iso: string): string | null => {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return null;
  const parts = viewedFormatter.formatToParts(moment);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find(part => part.type === type)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')} в ${get('hour')}:${get('minute')}`;
};
