import {
  CALC_TYPE_LABELS,
  type IPayrollAuditChange,
  type IPayrollAuditField,
  type PayrollAuditSection,
  type PayrollCalcType,
} from '../services/payrollService';
import { formatDate, formatMonthLabel } from './formatMoney';
import { toMoscowDateIso } from './moscowDate';
import { formatPayrollMoney } from './payrollFormat';

/**
 * Тексты записей «Истории изменений» карточки «Зарплаты» из аудита (GET /payroll/terms/employee/:id/audit-changes):
 * заголовок, строки «было → стало», пояснение и «Изменил: ФИО · дата».
 */

const SECTION_LABELS: Record<PayrollAuditSection, string> = {
  one_time: 'Разовая доплата',
  deduction: 'Удержание',
  compensation_stop: '«Без проезда»',
  overtime_stop: '«Без переработки»',
  salary_by_days: '«Расчёты по дням»',
  remainder_block: 'Блокировка премии',
  housing: 'Проживание',
  ktu: 'КТУ',
  brigade_share: 'Доля в бригаде',
  recalc: 'Пересчёт',
  brigade_transfer: 'Оклад закрыт: перевод в бригаду',
  terms: 'Исправлены условия',
};

const OP_LABELS: Partial<Record<IPayrollAuditChange['op'], string>> = {
  added: 'добавлено',
  updated: 'изменено',
  deleted: 'удалено',
  restored: 'возвращено',
  settled: 'доплачено',
};

const HOUSING_KINDS: Record<string, string> = { apartment: 'квартира', dormitory: 'общежитие' };

/** Значение поля для показа; null — «—» (у «По» — «бессрочно»). */
export const formatAuditValue = (field: IPayrollAuditField, value: string | null): string => {
  if (value === null) return field.key === 'date_to' ? 'бессрочно' : '—';
  switch (field.type) {
    case 'money': {
      const money = formatPayrollMoney(value);
      return money === null ? value : `${money} ₽`;
    }
    case 'date': return formatDate(value.slice(0, 10));
    case 'month': return formatMonthLabel(value);
    case 'bool': return value === 'true' ? 'да' : 'нет';
    case 'number': return value.replace('.', ',');
    case 'calc_type': return CALC_TYPE_LABELS[value as PayrollCalcType] ?? value;
    case 'housing_kind': return HOUSING_KINDS[value] ?? value;
    default: return value;
  }
};

/** Заголовок: «Разовая доплата за ноябрь 2026 — изменено», «Удержание «Питание» за …», «Исправлены условия с 01.08.2026». */
export const auditChangeTitle = (change: IPayrollAuditChange): string => {
  if (change.section === 'brigade_transfer') {
    return change.date ? `Оклад закрыт с ${formatDate(change.date)}: перевод в бригаду` : SECTION_LABELS.brigade_transfer;
  }
  let title = SECTION_LABELS[change.section];
  if (change.context) title += change.section === 'deduction' ? ` «${change.context}»` : `, ${change.context}`;
  if (change.month) title += ` за ${formatMonthLabel(change.month)}`;
  if (change.section === 'terms' && change.date) title += ` с ${formatDate(change.date)}`;
  const op = OP_LABELS[change.op];
  return op ? `${title} — ${op}` : title;
};

/** Пояснения под полями: файлы, более поздние условия, месяцы пересчёта. */
export const auditChangeNotes = (change: IPayrollAuditChange): string[] => {
  const notes: string[] = [];
  if (change.previous_from) notes.push(`Прежние условия действовали с ${formatDate(change.previous_from)}`);
  if (change.later_dates.length > 0) {
    notes.push(`Убраны и более поздние условия: ${change.later_dates.map(date => `с ${formatDate(date)}`).join(', ')}`);
  }
  if (change.months.length > 0) notes.push(`За ${change.months.map(formatMonthLabel).join(', ')}`);
  if (change.files_added > 0 || change.files_removed > 0) {
    notes.push(`Файлы: ${[
      change.files_added > 0 ? `добавлено ${change.files_added}` : null,
      change.files_removed > 0 ? `убрано ${change.files_removed}` : null,
    ].filter(Boolean).join(', ')}`);
  }
  return notes;
};

/** «Изменил: ФИО · 08.12.2026»; без автора — «Автоматически · …». Дата — по Москве, как у остального журнала. */
export const auditChangeAuthor = (change: IPayrollAuditChange): string => {
  const changedOn = formatDate(toMoscowDateIso(new Date(change.at)));
  return change.author ? `Изменил: ${change.author} · ${changedOn}` : `Автоматически · ${changedOn}`;
};
