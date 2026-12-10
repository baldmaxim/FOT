/**
 * Проверка ввода /api/hiring-onboarding (миграции 399, 401): поля черновика бланка, «Согласовать оффер»,
 * действия с version, назначение оформления. Сообщения — для пользователя, первое из них уходит в 400.
 */
import { z } from 'zod';

import { addDays } from '../services/timesheet-range.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';

// ─── Поля ─────────────────────────────────────────────────────────────────────────────────────────────────

const isCalendarDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** Строка с понятным сообщением, если поля нет вовсе: иначе zod ответит «Required». */
const text = (message: string) => z.string({ required_error: message, invalid_type_error: message });

/** Дата выхода: не раньше месяца назад (оформляют задним числом) и не дальше года вперёд. */
export const startDateSchema = text('Укажите дату выхода').refine(isCalendarDate, 'Некорректная дата выхода').refine((value) => {
  const today = moscowTodayIso();
  return value >= addDays(today, -31) && value <= addDays(today, 366);
}, 'Дата выхода — не раньше месяца назад и не позже года вперёд');

const optionalText = (max: number) => z.string().trim().max(max, `Не длиннее ${max} символов`)
  .transform(value => (value === '' ? null : value)).nullable().optional();

/** Деньги: ≤ 10 цифр до запятой и ≤ 2 после; лишний знак — 400, а не молчаливое округление NUMERIC. */
const moneySchema = z.union([z.string(), z.number()]).nullable().optional().transform((value, ctx) => {
  if (value == null) return value;
  const text = String(value).trim().replace(/\s/g, '').replace(',', '.');
  if (text === '') return null;
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Сумма — число, не больше двух знаков после запятой' });
    return z.NEVER;
  }
  return text;
});

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время — ЧЧ:ММ').nullable().optional();

export const versionSchema = text('Обновите страницу: нет версии бланка')
  .min(1, 'Обновите страницу: нет версии бланка');

export const draftSchema = z.object({
  version: versionSchema,
  contract_type: z.enum(['labor', 'gph', 'fixed_term']).nullable().optional(),
  department_name: optionalText(300),
  employee_full_name: z.string().trim().min(1, 'ФИО обязательно').max(300).optional(),
  position_title: optionalText(300),
  reports_to: optionalText(300),
  start_date: startDateSchema.optional(),
  schedule_type: z.enum(['5_2_holidays', '5_2_2sat', '5_2_2sat_holidays', '5_2_1sat_holidays', '6_1', '7_0'])
    .nullable().optional(),
  work_time_from: timeSchema,
  work_time_to: timeSchema,
  lunch_text: optionalText(200),
  work_place_type: z.enum(['office', 'object']).nullable().optional(),
  work_place_text: optionalText(300),
  probation_type: z.enum(['3m', 'other']).nullable().optional(),
  probation_text: optionalText(200),
  salary_probation: moneySchema,
  salary_main: moneySchema,
  salary_base_part: moneySchema,
  salary_bonus_part: moneySchema,
  extra_travel: z.boolean().optional(),
  extra_mobile: z.boolean().optional(),
  extra_workwear: z.boolean().optional(),
  extra_other: optionalText(500),
});

export const createSchema = z.object({
  candidate_id: z.coerce.number({ invalid_type_error: 'Не выбран кандидат' }).int('Не выбран кандидат')
    .positive('Не выбран кандидат'),
  start_date: startDateSchema,
  manager_user_id: text('Выберите руководителя').uuid('Выберите руководителя'),
});

export const userIdSchema = (message: string) => text(message).uuid(message);

export const commentSchema = (min: number, emptyMessage: string) => text(emptyMessage).trim()
  .min(min, emptyMessage).max(2000, 'Комментарий не длиннее 2000 символов');

export const reasonSchema = z.string().trim().max(1000, 'Причина не длиннее 1000 символов')
  .transform(value => (value === '' ? null : value)).nullable().optional();

export const scheduleSchema = z.object({
  version: versionSchema,
  responsible_user_id: userIdSchema('Выберите ответственного'),
  date: text('Укажите дату оформления').refine(isCalendarDate, 'Некорректная дата оформления'),
  time: text('Укажите время оформления').regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время оформления — ЧЧ:ММ'),
});
