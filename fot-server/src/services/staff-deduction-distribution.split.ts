/**
 * «Питание на участок» (миграция 404): деление суммы участка по отработанным дням — чистые функции, без БД.
 *
 * Доля = сумма × дни человека ÷ Σ дней, в целых рублях (решение 10.12; BigInt: 9 999 999 999 ₽ × 31 день не
 * помещается в точность double). Сумма участка — только целыми рублями. Недостающие рубли раздаются по наибольшим
 * остаткам; ничьи — остаток ↓, дни ↓, employee_id ↑. Σ долей = сумме участка ровно.
 */
import { createHash } from 'crypto';

export interface IDaysItem {
  employee_id: number;
  days: number;
}

export interface ISplitShare extends IDaysItem {
  kopecks: bigint;
}

export type SplitRefusal =
  /** Нет рабочих с днями > 0 (или убраны все). */
  | 'no_days'
  /** Сумма с копейками: доли целыми рублями ровно её не дадут. */
  | 'not_whole_rubles'
  /** У кого-то доля меньше рубля. */
  | 'below_ruble'
  /** Один сотрудник дважды. */
  | 'duplicate';

export type SplitResult = { ok: true; shares: ISplitShare[]; totalDays: number } | { ok: false; reason: SplitRefusal };

export const SPLIT_REFUSAL_MESSAGES: Record<SplitRefusal, string> = {
  no_days: 'Нет рабочих с отработанными днями',
  not_whole_rubles: 'Сумма на участок — целыми рублями',
  below_ruble: 'При указанной сумме у некоторых сотрудников удержание меньше рубля',
  duplicate: 'Сотрудник указан дважды',
};

/** Рубли (не больше двух знаков после запятой, проверено zod) → копейки, без арифметики double. */
export const amountToKopecks = (amount: number | string): bigint => {
  const text = typeof amount === 'number' ? amount.toFixed(2) : amount.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`Некорректная сумма: ${text}`);
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
};

/** Копейки → «12345.67» (как NUMERIC::text). */
export const kopecksToAmount = (kopecks: bigint): string => {
  const sign = kopecks < 0n ? '-' : '';
  const abs = kopecks < 0n ? -kopecks : kopecks;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
};

const KOPECKS_PER_RUBLE = 100n;

/**
 * Делит totalKopecks (целые рубли) по дням долями в целых рублях; ответ — в копейках. Строки с 0 дней не участвуют
 * (в ответе их нет). Порядок ответа — employee_id ↑.
 */
export const splitByDays = (totalKopecks: bigint, items: readonly IDaysItem[]): SplitResult => {
  const seen = new Set<number>();
  for (const item of items) {
    if (seen.has(item.employee_id)) return { ok: false, reason: 'duplicate' };
    seen.add(item.employee_id);
  }
  if (totalKopecks % KOPECKS_PER_RUBLE !== 0n) return { ok: false, reason: 'not_whole_rubles' };
  const working = items.filter((item) => item.days > 0);
  const totalDays = working.reduce((sum, item) => sum + item.days, 0);
  if (working.length === 0 || totalDays <= 0) return { ok: false, reason: 'no_days' };

  const totalRubles = totalKopecks / KOPECKS_PER_RUBLE;
  const denominator = BigInt(totalDays);
  const parts = working.map((item) => {
    const numerator = totalRubles * BigInt(item.days);
    return { ...item, rubles: numerator / denominator, remainder: numerator % denominator };
  });
  let leftover = totalRubles - parts.reduce((sum, part) => sum + part.rubles, 0n);
  const order = [...parts].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    if (a.days !== b.days) return b.days - a.days;
    return a.employee_id - b.employee_id;
  });
  for (const part of order) {
    if (leftover <= 0n) break;
    part.rubles += 1n;
    leftover -= 1n;
  }
  if (parts.some((part) => part.rubles <= 0n)) return { ok: false, reason: 'below_ruble' };

  const shares = parts
    .map(({ employee_id, days, rubles }) => ({ employee_id, days, kopecks: rubles * KOPECKS_PER_RUBLE }))
    .sort((a, b) => a.employee_id - b.employee_id);
  return { ok: true, shares, totalDays };
};

/** JSON с ключами по алфавиту на всех уровнях: хеш не зависит от порядка полей. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const sortedNumbers = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);
const sortedStrings = (values: readonly string[]): string[] => [...values].sort();

/** Что выбрал пользователь: от этого зависит хеш тела создания (ключ повтора). */
export interface IDistributionRequest {
  /** YYYY-MM. */
  month: string;
  supervisor_employee_id: number;
  brigade_ids: readonly string[];
  excluded_employee_ids: readonly number[];
  total_kopecks: bigint;
}

const requestPayload = (request: IDistributionRequest) => ({
  month: request.month,
  supervisor_employee_id: request.supervisor_employee_id,
  brigade_ids: sortedStrings(request.brigade_ids),
  excluded_employee_ids: sortedNumbers(request.excluded_employee_ids),
  total: request.total_kopecks.toString(),
});

/** Хеш тела создания: порядок бригад и убранных не важен. */
export const requestHash = (request: IDistributionRequest): string => sha256(canonicalJson(requestPayload(request)));

export interface IPreviewHashRow {
  employee_id: number;
  days: number;
  /** {id бригады: дни}. */
  brigade_days: Readonly<Record<string, number>>;
  kopecks: bigint;
}

/**
 * Хеш превью: параметры + отсортированные строки (сотрудник, дни, дни по бригадам, сумма). Совпал при сохранении —
 * пользователь видел ровно то, что запишется; не совпал — 409 с новым превью.
 */
export const previewHash = (request: IDistributionRequest, rows: readonly IPreviewHashRow[]): string => sha256(
  canonicalJson({
    request: requestPayload(request),
    rows: [...rows]
      .sort((a, b) => a.employee_id - b.employee_id)
      .map((row) => ({
        employee_id: row.employee_id,
        days: row.days,
        brigade_days: row.brigade_days,
        amount: row.kopecks.toString(),
      })),
  }),
);
