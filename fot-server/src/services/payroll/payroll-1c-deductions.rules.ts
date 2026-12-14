/**
 * Удержания из 1С по API (миграция 413) — чистые правила, без БД.
 *
 * Снимок организация × месяц: все строки четырёх видов (займ, исп. документ, третье лицо, банк. издержки) за месяц
 * начисления. Новый снимок целиком заменяет прежний; версия назначается в 1С при формировании снимка: меньшая — stale,
 * та же с другим содержимым — конфликт. Хеш — по отсортированным строкам (перестановка строк — не конфликт).
 *
 * Учёт строки — одно правило для экрана, «Итого», листка, остатка для 1С и окна (evaluateDeductionMonth): удержание
 * вычитается из «Остатка к выплате», если «Сумма» содержит начисление до удержания, а выплата по нему уже вычтена.
 * Отпуск и больничный — никогда: «Сумма» берёт их уже уменьшенной ведомостью (absencePayLine), а проверка «строка =
 * ведомость» (absence_payout_mismatch) не даст вычесть дважды при любой статье «Оплачено». Документ «прочее» — неясно,
 * есть ли начисление в «Сумме»: не вычитается и не отдаёт остаток. Месяцы до DEDUCTIONS_1C_COUNTED_FROM — только показ.
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../../utils/canonical-json.js';

/** С какого месяца начисления удержания 1С вычитаются из остатка (решение пользователя 14.12.2026). */
export const DEDUCTIONS_1C_COUNTED_FROM = '2026-11';

export const DEDUCTION_1C_KINDS = ['loan_repayment', 'writ_deduction', 'third_party', 'bank_fees'] as const;
export type Deduction1cKind = typeof DEDUCTION_1C_KINDS[number];

export const DEDUCTION_1C_SOURCES = ['salary', 'bonus', 'dismissal', 'vacation', 'sick_leave', 'other'] as const;
export type Deduction1cSource = typeof DEDUCTION_1C_SOURCES[number];

/** Организации снимка — те же, что у ведомостей и остатка для 1С: ИНН → код. */
export const DEDUCTIONS_1C_ORGANIZATIONS: Readonly<Record<string, 'su10' | 'sm'>> = {
  '7736255508': 'su10',
  '7705794997': 'sm',
};

export const DEDUCTIONS_1C_MAX_ROWS = 5000;
/** 10 000 000,00 ₽ в копейках — предел строки и суммы сотрудника за месяц (по модулю). */
export const DEDUCTION_1C_MAX_CENTS = 1_000_000_000;
export const DEDUCTIONS_1C_MAX_VERSION = Number.MAX_SAFE_INTEGER;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONEY_RE = /^-?\d{1,8}\.\d{2}$/;
const KIND_SET: ReadonlySet<string> = new Set(DEDUCTION_1C_KINDS);
const SOURCE_SET: ReadonlySet<string> = new Set(DEDUCTION_1C_SOURCES);

export interface IDeductionSnapshotRow {
  /** Номер строки в теле (с 0) — для ошибок и ответа. */
  index: number;
  employeeId: number | null;
  idAll: string | null;
  fullName: string | null;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  cents: number;
}

export interface IDeductionSnapshot {
  organizationInn: string;
  /** YYYY-MM. */
  month: string;
  version: number;
  /** Строки без нулевых. */
  rows: IDeductionSnapshotRow[];
  /** Сколько нулевых строк отброшено. */
  zeroRows: number;
  contentHash: string;
}

export interface IDeductionError {
  path: string;
  message: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** «-30000.50» → -3000050. */
export const centsOfMoney = (value: string): number => {
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2));
  return negative ? -cents : cents;
};

export const centsToMoney = (cents: number): string => {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

/** Хеш содержимого: организация, месяц и строки, отсортированные, — без версии и без порядка строк в теле. */
export const deductionSnapshotHash = (
  snapshot: Pick<IDeductionSnapshot, 'organizationInn' | 'month'> & { rows: readonly Omit<IDeductionSnapshotRow, 'index'>[] },
): string => {
  const rows = snapshot.rows
    .map(row => canonicalJson({
      employee_id: row.employeeId, id_all: row.idAll, full_name: row.fullName, kind: row.kind, source: row.source, cents: row.cents,
    }))
    .sort();
  return createHash('sha256')
    .update(canonicalJson({ organization_inn: snapshot.organizationInn, month: snapshot.month, rows }))
    .digest('hex');
};

/** Разбор тела снимка: все ошибки сразу, с путём поля. */
export const parseDeductionSnapshot = (body: unknown): { snapshot: IDeductionSnapshot | null; errors: IDeductionError[] } => {
  const errors: IDeductionError[] = [];
  const fail = (path: string, message: string): void => { errors.push({ path, message }); };
  if (!isObject(body)) return { snapshot: null, errors: [{ path: '', message: 'тело — объект снимка' }] };
  const str = (value: unknown): string | null => (typeof value === 'string' ? value.trim() : null);

  const inn = str(body.organization_inn);
  if (!inn || !DEDUCTIONS_1C_ORGANIZATIONS[inn]) fail('organization_inn', 'ИНН СУ-10 7736255508 или СМ 7705794997');
  const month = str(body.month);
  if (!month || !MONTH_RE.test(month)) fail('month', 'месяц начисления YYYY-MM');
  const version = body.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= 0) {
    fail('version', `целое от 1 до ${DEDUCTIONS_1C_MAX_VERSION}`);
  }
  if (!Array.isArray(body.rows)) {
    fail('rows', 'массив строк (пустой — удержаний за месяц нет)');
    return { snapshot: null, errors };
  }
  const list = body.rows as unknown[];
  if (list.length > DEDUCTIONS_1C_MAX_ROWS) fail('rows', `не больше ${DEDUCTIONS_1C_MAX_ROWS} строк`);

  const rows: IDeductionSnapshotRow[] = [];
  let zeroRows = 0;
  list.forEach((raw, index) => {
    const at = (path: string): string => `rows[${index}]${path ? `.${path}` : ''}`;
    const before = errors.length;
    if (!isObject(raw)) {
      fail(at(''), 'строка — объект');
      return;
    }
    const employee = isObject(raw.employee) ? raw.employee : null;
    if (!employee) fail(at('employee'), 'объект сотрудника обязателен');
    const employeeIdRaw = employee?.employee_id ?? null;
    if (employeeIdRaw !== null && (typeof employeeIdRaw !== 'number' || !Number.isSafeInteger(employeeIdRaw) || employeeIdRaw <= 0)) {
      fail(at('employee.employee_id'), 'ID_FOT — целое > 0 или null');
    }
    const idAllRaw = employee?.id_all ?? null;
    if (idAllRaw !== null && (typeof idAllRaw !== 'string' || !UUID_RE.test(idAllRaw.trim()))) {
      fail(at('employee.id_all'), 'код физлица 1С — UUID или null');
    }
    if (employee && employeeIdRaw === null && idAllRaw === null) fail(at('employee'), 'нужен employee_id (ID_FOT) или id_all');
    const fullName = str(employee?.full_name);
    if (employee?.full_name !== undefined && employee.full_name !== null && (fullName === null || fullName.length > 300)) {
      fail(at('employee.full_name'), 'строка до 300 символов');
    }
    const kind = str(raw.kind);
    if (!kind || !KIND_SET.has(kind)) fail(at('kind'), `одно из: ${DEDUCTION_1C_KINDS.join(', ')}`);
    const source = str(raw.source);
    if (!source || !SOURCE_SET.has(source)) fail(at('source'), `одно из: ${DEDUCTION_1C_SOURCES.join(', ')}`);
    const amount = raw.amount;
    if (typeof amount !== 'string' || !MONEY_RE.test(amount)) {
      fail(at('amount'), 'строка «30000.00»: ровно 2 знака после точки, минус — сторно');
    } else if (Math.abs(centsOfMoney(amount)) > DEDUCTION_1C_MAX_CENTS) {
      fail(at('amount'), 'по модулю не больше 10000000.00');
    }
    if (errors.length > before) return;
    const cents = centsOfMoney(amount as string);
    if (cents === 0) {
      zeroRows += 1;
      return;
    }
    rows.push({
      index,
      employeeId: employeeIdRaw as number | null,
      idAll: idAllRaw === null ? null : (idAllRaw as string).trim().toLowerCase(),
      fullName: fullName || null,
      kind: kind as Deduction1cKind,
      source: source as Deduction1cSource,
      cents,
    });
  });

  // Сумма сотрудника за месяц — тот же предел, что у строки: столбцы «К выплате» — NUMERIC(12,2).
  const byPerson = new Map<string, number>();
  for (const row of rows) {
    const key = row.employeeId !== null ? `id:${row.employeeId}` : `all:${row.idAll}`;
    byPerson.set(key, (byPerson.get(key) ?? 0) + row.cents);
  }
  for (const [key, cents] of byPerson) {
    if (Math.abs(cents) > DEDUCTION_1C_MAX_CENTS) fail('rows', `сумма сотрудника ${key} по модулю больше 10000000.00`);
  }
  if (errors.length > 0) return { snapshot: null, errors };
  const base = { organizationInn: inn as string, month: month as string, rows };
  return {
    snapshot: { ...base, version: version as number, zeroRows, contentHash: deductionSnapshotHash(base) },
    errors,
  };
};

export type DeductionSnapshotAction = 'new' | 'replaced' | 'unchanged' | 'stale' | 'revision_conflict';

/**
 * Решение по версии: нет снимка — new; меньшая версия — stale (старое тело не затирает свежее); та же — unchanged или
 * revision_conflict по хешу; большая — replaced (строки переписываются и сопоставляются заново).
 */
export const decideDeductionSnapshot = (
  stored: { version: number; contentHash: string } | null,
  incoming: Pick<IDeductionSnapshot, 'version' | 'contentHash'>,
): DeductionSnapshotAction => {
  if (!stored) return 'new';
  if (incoming.version < stored.version) return 'stale';
  if (incoming.version === stored.version) return incoming.contentHash === stored.contentHash ? 'unchanged' : 'revision_conflict';
  return 'replaced';
};

/** Почему строка не вошла в остаток. */
export type Deduction1cSkipReason =
  | 'before_counted_from' | 'unmatched' | 'organization_mismatch' | 'gph' | 'already_in_payout' | 'unknown_source';

/**
 * Что мешает отдать остаток месяца (только месяцы с DEDUCTIONS_1C_COUNTED_FROM):
 *  - pending — организация сотрудника подключена, а снимка за месяц нет;
 *  - unmatched — строка месяца без сотрудника похожа на него или его строка — другой организации;
 *  - unknown_source — строка документа «прочее»;
 *  - duplicate — учтённая строка вида и удержание ФОТ того же вида (onec_deduction_code) в месяце.
 */
export type Deduction1cIssue = 'pending' | 'unmatched' | 'unknown_source' | 'duplicate';
export const DEDUCTION_1C_ISSUES: readonly Deduction1cIssue[] = ['pending', 'unmatched', 'unknown_source', 'duplicate'];

/** Строка снимка сотрудника. */
export interface IDeductionLineFacts {
  lineId: number;
  /** YYYY-MM — месяц снимка. */
  month: string;
  organizationInn: string;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  /** NUMERIC текстом. */
  amount: string;
}

/** Сотрудник × месяц: организации (su10/sm) на чтение, ГПХ, виды 1С, которые дублируют его удержания ФОТ месяца. */
export interface IDeductionMonthContext {
  orgCodes: readonly string[];
  gph: boolean;
  fotKinds: ReadonlySet<Deduction1cKind>;
  /** Подключённая организация сотрудника без снимка за месяц. */
  snapshotMissing: boolean;
  /** Строка месяца без сотрудника похожа на этого сотрудника. */
  similarUnmatched: boolean;
}

export interface IDeductionLineResult extends IDeductionLineFacts {
  counted: boolean;
  skip_reason: Deduction1cSkipReason | null;
}

export interface IDeductionMonthResult {
  month: string;
  countedCents: number;
  sourceCents: number;
  lines: IDeductionLineResult[];
  issues: Deduction1cIssue[];
  /** Виды, у которых учтённая строка 1С совпала с удержанием ФОТ. */
  duplicates: Deduction1cKind[];
}

const toCents = (amount: string): number => Math.round(Number(amount) * 100);

/** Почему строка не вычитается; null — вычитается. */
export const deductionSkipReason = (line: IDeductionLineFacts, context: IDeductionMonthContext): Deduction1cSkipReason | null => {
  if (line.month < DEDUCTIONS_1C_COUNTED_FROM) return 'before_counted_from';
  const code = DEDUCTIONS_1C_ORGANIZATIONS[line.organizationInn];
  if (!code || !context.orgCodes.includes(code)) return 'organization_mismatch';
  if (context.gph) return 'gph';
  if (line.source === 'vacation' || line.source === 'sick_leave') return 'already_in_payout';
  if (line.source === 'other') return 'unknown_source';
  return null;
};

/** Сотрудник × месяц: учтённое, пришедшее, строки с причинами и что мешает отдать остаток. */
export const evaluateDeductionMonth = (
  month: string,
  lines: readonly IDeductionLineFacts[],
  context: IDeductionMonthContext,
): IDeductionMonthResult => {
  const results = lines.map((line): IDeductionLineResult => {
    const reason = deductionSkipReason(line, context);
    return { ...line, counted: reason === null, skip_reason: reason };
  });
  const issues = new Set<Deduction1cIssue>();
  const duplicates = new Set<Deduction1cKind>();
  if (month >= DEDUCTIONS_1C_COUNTED_FROM) {
    if (context.snapshotMissing) issues.add('pending');
    if (context.similarUnmatched || results.some(line => line.skip_reason === 'organization_mismatch')) issues.add('unmatched');
    if (results.some(line => line.skip_reason === 'unknown_source')) issues.add('unknown_source');
    for (const line of results) {
      if (line.counted && context.fotKinds.has(line.kind)) duplicates.add(line.kind);
    }
    if (duplicates.size > 0) issues.add('duplicate');
  }
  return {
    month,
    countedCents: results.filter(line => line.counted).reduce((sum, line) => sum + toCents(line.amount), 0),
    sourceCents: results.reduce((sum, line) => sum + toCents(line.amount), 0),
    lines: results,
    issues: DEDUCTION_1C_ISSUES.filter(issue => issues.has(issue)),
    duplicates: DEDUCTION_1C_KINDS.filter(kind => duplicates.has(kind)),
  };
};
