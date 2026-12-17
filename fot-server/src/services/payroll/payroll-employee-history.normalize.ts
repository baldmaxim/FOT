/**
 * Журнал изменений сотрудника в «Зарплате» из audit_logs: разовые доплаты, удержания, «Без проезда»,
 * «Без переработки», «Расчёты по дням», «Блокировка премии», проживание, КТУ и доля бригады, «Доплачено»,
 * закрытие оклада при переводе в бригаду и исправление условий оплаты (строки той же или более поздней даты
 * удаляются — прежние значения есть только в аудите). Чтение — payroll-employee-history.service.ts.
 *
 * Деньги — строками как в аудите (NUMERIC текстом или число JSON), без арифметики.
 */

export type PayrollAuditSection =
  | 'one_time' | 'deduction' | 'compensation_stop' | 'overtime_stop' | 'salary_by_days' | 'remainder_block'
  | 'housing' | 'ktu' | 'brigade_share' | 'recalc' | 'brigade_transfer' | 'terms';

export type PayrollAuditOp = 'added' | 'updated' | 'deleted' | 'restored' | 'settled' | 'closed' | 'corrected';

export type PayrollAuditFieldType = 'money' | 'date' | 'month' | 'text' | 'number' | 'bool' | 'calc_type' | 'housing_kind';

export interface IPayrollAuditField {
  key: string;
  label: string;
  type: PayrollAuditFieldType;
  /** Было / стало; у добавления — только after, у удаления — только before. */
  before: string | null;
  after: string | null;
}

export interface IPayrollAuditChange {
  /** `audit:<id>` — уникален в журнале карточки. */
  id: string;
  /** Время изменения, ISO. */
  at: string;
  /** Кто изменил; null — автоматически (импорт, ночная задача). */
  author: string | null;
  section: PayrollAuditSection;
  op: PayrollAuditOp;
  /** Уточнение раздела: вид удержания, адрес проживания, отдел бригады. */
  context: string | null;
  /** Месяц записи (YYYY-MM). */
  month: string | null;
  /** Дата начала у исправленных условий и закрытия оклада (YYYY-MM-DD). */
  date: string | null;
  fields: IPayrollAuditField[];
  /** Исправление условий: прежние условия начинались с другой даты (YYYY-MM-DD). */
  previous_from: string | null;
  /** Исправление условий: удалены и более поздние условия — с этих дат. */
  later_dates: string[];
  /** «Доплачено»: за какие месяцы (YYYY-MM). */
  months: string[];
  /** Файлы правки: сколько добавлено и убрано. */
  files_added: number;
  files_removed: number;
}

export interface IPayrollAuditRow {
  id: number | string;
  at: Date | string;
  action: string;
  details: Record<string, unknown> | null;
  author: string | null;
  /** Только у PAYROLL_TERMS_ASSIGNED: прежние условия из пересчёта (348) и прежняя запись аудита. */
  recalc_previous?: unknown;
  previous_audit?: Record<string, unknown> | null;
  previous_alive?: boolean | null;
}

/** Действия, которые попадают в журнал карточки, и их раздел. */
export const PAYROLL_HISTORY_ACTIONS: Record<string, { section: PayrollAuditSection; op: PayrollAuditOp }> = {
  PAYROLL_ONE_TIME_SUPPLEMENT_ADDED: { section: 'one_time', op: 'added' },
  PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED: { section: 'one_time', op: 'updated' },
  PAYROLL_ONE_TIME_SUPPLEMENT_DELETED: { section: 'one_time', op: 'deleted' },
  PAYROLL_ONE_TIME_SUPPLEMENT_RESTORED: { section: 'one_time', op: 'restored' },
  STAFF_DEDUCTION_ADDED: { section: 'deduction', op: 'added' },
  STAFF_DEDUCTION_UPDATED: { section: 'deduction', op: 'updated' },
  STAFF_DEDUCTION_DELETED: { section: 'deduction', op: 'deleted' },
  STAFF_DEDUCTION_RESTORED: { section: 'deduction', op: 'restored' },
  PAYROLL_COMPENSATION_STOP_ADDED: { section: 'compensation_stop', op: 'added' },
  PAYROLL_COMPENSATION_STOP_UPDATED: { section: 'compensation_stop', op: 'updated' },
  PAYROLL_COMPENSATION_STOP_DELETED: { section: 'compensation_stop', op: 'deleted' },
  PAYROLL_OVERTIME_STOP_ADDED: { section: 'overtime_stop', op: 'added' },
  PAYROLL_OVERTIME_STOP_UPDATED: { section: 'overtime_stop', op: 'updated' },
  PAYROLL_OVERTIME_STOP_DELETED: { section: 'overtime_stop', op: 'deleted' },
  PAYROLL_SALARY_BY_DAYS_ADDED: { section: 'salary_by_days', op: 'added' },
  PAYROLL_SALARY_BY_DAYS_UPDATED: { section: 'salary_by_days', op: 'updated' },
  PAYROLL_SALARY_BY_DAYS_DELETED: { section: 'salary_by_days', op: 'deleted' },
  PAYROLL_REMAINDER_BLOCK_ADDED: { section: 'remainder_block', op: 'added' },
  PAYROLL_REMAINDER_BLOCK_UPDATED: { section: 'remainder_block', op: 'updated' },
  PAYROLL_REMAINDER_BLOCK_DELETED: { section: 'remainder_block', op: 'deleted' },
  DORMITORY_STAY_ADDED: { section: 'housing', op: 'added' },
  DORMITORY_STAY_UPDATED: { section: 'housing', op: 'updated' },
  DORMITORY_STAY_DELETED: { section: 'housing', op: 'deleted' },
  BRIGADE_SALARY_KTU_SET: { section: 'ktu', op: 'updated' },
  BRIGADE_SALARY_SHARE_SET: { section: 'brigade_share', op: 'updated' },
  PAYROLL_TERMS_RECALC_SETTLED: { section: 'recalc', op: 'settled' },
  PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER: { section: 'brigade_transfer', op: 'closed' },
  PAYROLL_TERMS_ASSIGNED: { section: 'terms', op: 'corrected' },
};

/** Поля записей: подпись и тип. Остальные ключи (id, ФИО, источник, файлы) в журнал не идут. */
const FIELDS: ReadonlyArray<{ key: string; label: string; type: PayrollAuditFieldType }> = [
  { key: 'month', label: 'Месяц', type: 'month' },
  { key: 'amount', label: 'Сумма', type: 'money' },
  { key: 'ktu', label: 'КТУ', type: 'number' },
  { key: 'reason', label: 'Основание', type: 'text' },
  { key: 'kind_name', label: 'Вид', type: 'text' },
  { key: 'subkind_name', label: 'Подвид', type: 'text' },
  { key: 'date_from', label: 'С', type: 'date' },
  { key: 'date_to', label: 'По', type: 'date' },
  { key: 'kind', label: 'Где живёт', type: 'housing_kind' },
  { key: 'address', label: 'Адрес', type: 'text' },
  { key: 'check_in', label: 'Заезд', type: 'date' },
  { key: 'check_out', label: 'Выезд', type: 'date' },
  { key: 'since_on', label: 'Живёт с', type: 'date' },
  { key: 'paid', label: 'Платное', type: 'bool' },
  { key: 'suspended', label: 'Приостановлено', type: 'bool' },
  { key: 'worked_days', label: 'Дней', type: 'number' },
  { key: 'violation_date', label: 'Дата нарушения', type: 'date' },
  { key: 'violation_object_name', label: 'Объект нарушения', type: 'text' },
  { key: 'violation_place', label: 'Место нарушения', type: 'text' },
  { key: 'comment', label: 'Комментарий', type: 'text' },
];

/** Значение аудита → строка: числа и даты как есть, объект/массив — нет значения. */
const scalar = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Поле в формате `{ from, to }` (импорт проживания, КТУ, доля). */
const isFromTo = (value: unknown): value is { from?: unknown; to?: unknown } =>
  isRecord(value) && ('from' in value || 'to' in value) && Object.keys(value).every(key => key === 'from' || key === 'to');

/**
 * Одно и то же значение: деньги и числа — по величине («56900.00» из NUMERIC и 56900 из тела запроса),
 * остальное — строкой. Только сравнение: одинаковая десятичная запись даёт одно и то же число.
 */
const sameValue = (type: PayrollAuditFieldType, a: string | null, b: string | null): boolean => {
  if (a === null || b === null) return a === b;
  if (type === 'money' || type === 'number') {
    const left = Number(a);
    const right = Number(b);
    if (Number.isFinite(left) && Number.isFinite(right)) return left === right;
  }
  return a === b;
};

const monthOf = (value: unknown): string | null => {
  const text = scalar(value);
  return text && /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : null;
};

/** Изменённые поля «было → стало» двух снимков. */
function diffFields(before: Record<string, unknown>, after: Record<string, unknown>): IPayrollAuditField[] {
  return FIELDS.flatMap(({ key, label, type }) => {
    const from = scalar(before[key]);
    const to = scalar(after[key]);
    return sameValue(type, from, to) ? [] : [{ key, label, type, before: from, after: to }];
  });
}

/** Значимые поля одного снимка (добавление, удаление, возврат); «нет» у галочек не показываем. */
function snapshotFields(snapshot: Record<string, unknown>, side: 'before' | 'after'): IPayrollAuditField[] {
  return FIELDS.flatMap(({ key, label, type }) => {
    const value = scalar(snapshot[key]);
    if (value === null || (type === 'bool' && value === 'false')) return [];
    return [{ key, label, type, before: side === 'before' ? value : null, after: side === 'after' ? value : null }];
  });
}

const countOf = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

interface ITermsSnapshot {
  effective_from: string | null;
  calc_type: string | null;
  amount: string | null;
  bonus: string | null;
  travel: string | null;
}

const termsSnapshot = (value: Record<string, unknown>): ITermsSnapshot => ({
  effective_from: scalar(value.effective_from)?.slice(0, 10) ?? null,
  calc_type: scalar(value.calc_type),
  amount: scalar(value.monthly_salary) ?? scalar(value.hourly_rate),
  bonus: scalar(value.bonus_amount) === '0' ? null : scalar(value.bonus_amount),
  travel: scalar(value.travel_compensation) ?? scalar(value.travel),
});

/** Условия, которые правка удалила: впредь — `replaced_terms`; прошлые — из пересчёта (348) или прежней записи. */
function replacedTerms(row: IPayrollAuditRow, effectiveFrom: string): ITermsSnapshot[] {
  const details = row.details ?? {};
  if (Array.isArray(details.replaced_terms)) {
    return details.replaced_terms.filter(isRecord).map(termsSnapshot);
  }
  if (Array.isArray(row.recalc_previous)) {
    const removed = row.recalc_previous.filter(isRecord).map(termsSnapshot)
      .filter(terms => terms.effective_from !== null && terms.effective_from >= effectiveFrom);
    if (removed.length > 0) return removed;
  }
  if (row.previous_alive === false && isRecord(row.previous_audit)) return [termsSnapshot(row.previous_audit)];
  return [];
}

const TERMS_FIELDS: ReadonlyArray<{ key: keyof ITermsSnapshot; label: string; type: PayrollAuditFieldType }> = [
  { key: 'calc_type', label: 'Вид оплаты', type: 'calc_type' },
  { key: 'amount', label: 'Оклад / ставка', type: 'money' },
  { key: 'bonus', label: 'Премия', type: 'money' },
  { key: 'travel', label: 'Проезд', type: 'money' },
];

/** Исправление условий: было — удалённая строка той же (ближайшей) даты, стало — новые условия. */
function termsCorrection(row: IPayrollAuditRow, base: IPayrollAuditChange): IPayrollAuditChange | null {
  const details = row.details ?? {};
  const effectiveFrom = scalar(details.effective_from);
  if (!effectiveFrom) return null;
  const replaced = replacedTerms(row, effectiveFrom)
    .sort((a, b) => (a.effective_from ?? '').localeCompare(b.effective_from ?? ''));
  if (replaced.length === 0) return null;
  const [first, ...later] = replaced;
  const next = termsSnapshot(details);
  const fields = TERMS_FIELDS.flatMap(({ key, label, type }) => {
    // Проезд в прежних источниках бывает не записан — без него не сравниваем.
    if (key === 'travel' && !Array.isArray(details.replaced_terms)) return [];
    const before = first[key];
    const after = next[key];
    return sameValue(type, before, after) ? [] : [{ key, label, type, before, after }];
  });
  const laterDates = later.map(terms => terms.effective_from).filter((date): date is string => date !== null);
  const previousFrom = first.effective_from !== effectiveFrom ? first.effective_from : null;
  // Сохранили те же значения на ту же дату — не исправление.
  if (fields.length === 0 && laterDates.length === 0 && previousFrom === null) return null;
  return { ...base, date: effectiveFrom, fields, previous_from: previousFrom, later_dates: laterDates };
}

/** Строка аудита → запись журнала; null — не по теме или без видимых изменений. */
export function normalizePayrollAuditRow(row: IPayrollAuditRow): IPayrollAuditChange | null {
  const meta = PAYROLL_HISTORY_ACTIONS[row.action];
  if (!meta) return null;
  const details = row.details ?? {};
  const at = row.at instanceof Date ? row.at.toISOString() : new Date(row.at).toISOString();
  const base: IPayrollAuditChange = {
    id: `audit:${row.id}`,
    at,
    author: row.author ?? null,
    section: meta.section,
    op: meta.op,
    context: null,
    month: null,
    date: null,
    fields: [],
    previous_from: null,
    later_dates: [],
    months: [],
    files_added: countOf(details.files_added),
    files_removed: countOf(details.files_removed),
  };

  if (meta.section === 'terms') return termsCorrection(row, base);

  if (meta.section === 'recalc') {
    return {
      ...base,
      fields: [{ key: 'total', label: 'Доплачено', type: 'money', before: null, after: scalar(details.total) }],
      months: Array.isArray(details.months)
        ? details.months.map(monthOf).filter((month): month is string => month !== null)
        : [],
    };
  }

  if (meta.section === 'brigade_transfer') {
    return { ...base, date: scalar(details.date) };
  }

  // Снимки «было / стало»: from/to (правка) или before/after (распределение питания).
  const from = isRecord(details.from) ? details.from : isRecord(details.before) ? details.before : null;
  const to = isRecord(details.to) ? details.to : isRecord(details.after) ? details.after : null;
  const current = to ?? from ?? details;

  let fields: IPayrollAuditField[];
  if (from && to) {
    fields = diffFields(from, to);
  } else {
    // Поля `{ from, to }` (импорт проживания, КТУ, доля) — изменение, остальное — снимок записи.
    const changed = FIELDS.flatMap(({ key, label, type }) => {
      const value = details[key];
      if (!isFromTo(value)) return [];
      const before = scalar(value.from);
      const after = scalar(value.to);
      return sameValue(type, before, after) ? [] : [{ key, label, type, before, after }];
    });
    const plain = Object.fromEntries(Object.entries(details).filter(([, value]) => !isFromTo(value)));
    fields = changed.length > 0 || meta.op === 'updated'
      ? changed
      : snapshotFields(plain, meta.op === 'deleted' ? 'before' : 'after');
  }

  if (meta.op === 'updated' && fields.length === 0 && base.files_added === 0 && base.files_removed === 0) return null;

  const context = meta.section === 'deduction'
    ? scalar(current.kind_name)
    : meta.section === 'housing'
      ? scalar(current.address)
      : meta.section === 'ktu' || meta.section === 'brigade_share'
        ? scalar(details.department)
        : null;
  // Месяц — в заголовке; в полях — только если он сам менялся.
  const month = monthOf(current.month ?? details.month);
  return {
    ...base,
    context,
    month,
    // Вид удержания и адрес у добавления/удаления — уже в заголовке (context).
    fields: fields
      .filter(field => field.key !== 'month' || (field.before !== null && field.after !== null))
      .filter(field => meta.op === 'updated' || !context || (field.key !== 'kind_name' && field.key !== 'address')),
  };
}
