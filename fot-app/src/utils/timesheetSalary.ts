import type { IPayrollCalcLine } from '../services/payrollService';
import type { TimesheetEmployee, TimesheetEntry, TimesheetStatus } from '../types';
import type {
  ITimesheetSalaryObject,
  ITimesheetSalaryObjectMember,
  ITimesheetSalaryResponse,
  ITimesheetSalaryRow,
  ITimesheetSalaryShareConflict,
  TimesheetSalaryErrorCode,
} from '../types/timesheet';
import { calcLineDaysNote, calcMissingNote } from './payrollCalc';
import { formatPaidAmount } from './payrollPaid';
import { formatTimesheetEmployeeName } from './timesheetDisplay';

/** Строка вкладки «Зарплата» у сотрудника, если он в составе (начальник участка, «Руководитель» — нет). */
export const findSalaryRow = (
  data: ITimesheetSalaryResponse | undefined,
  employee: TimesheetEmployee,
): ITimesheetSalaryRow | null => {
  if (!data) return null;
  const source = employee.source ?? 'department';
  if (source !== 'department') return null;
  return data.rows.find(row => row.employee_id === employee.id) ?? null;
};

/** «141 818,18»; суммы нет — «—». */
export const formatSalaryAmount = (amount: string | null): string => (
  amount === null ? '—' : formatPaidAmount(Number(amount))
);

/** '1.5' → '1,5'. */
export const formatKtu = (value: string): string => value.replace('.', ',');

/** КТУ строкой ('1.56') → сотые (156), как на сервере. */
export const ktuHundredths = (value: string): number => Math.round(Number(value) * 100);

/** Пределы КТУ в сотых (414): из access ответа (370: начальник участка — 0,80…1,60); нет access — 0,00…2,20. */
export const ktuRangeOf = (data: ITimesheetSalaryResponse | undefined): { min: number; max: number } => ({
  min: ktuHundredths(data?.access?.ktu_min ?? '0'),
  max: ktuHundredths(data?.access?.ktu_max ?? '2.2'),
});

/** «0,80» — граница КТУ в подсказках и ошибках. */
export const formatKtuBound = (hundredths: number): string => (hundredths / 100).toFixed(2).replace('.', ',');

/** «КТУ — от 0,80 до 1,60, не больше двух знаков после запятой». */
export const ktuRangeMessage = (range: { min: number; max: number }): string => (
  `КТУ — от ${formatKtuBound(range.min)} до ${formatKtuBound(range.max)}, не больше двух знаков после запятой`
);

/**
 * Ввод КТУ (414): «1,56», «1.56», «1», «,5» → сотые; больше двух знаков, не число или вне пределов — null. Пустое — null
 * (не сохраняется).
 */
export const parseKtuInput = (raw: string, range: { min: number; max: number }): number | null => {
  const text = raw.trim().replace(',', '.');
  if (!/^\d*(\.\d{0,2})?$/.test(text) || !/\d/.test(text)) return null;
  const hundredths = Math.round(Number(text) * 100);
  return hundredths >= range.min && hundredths <= range.max ? hundredths : null;
};

/**
 * Права правки «Зарплаты по объектам» (370): право вкладки ∧ access ответа. КТУ — право вкладки и can_edit строки;
 * «Выработка, ₽» и «Доля» — ещё и access (начальнику участка закрыты — значение показывается текстом).
 */
export const canEditSalaryOutput = (data: ITimesheetSalaryResponse | undefined, canEdit: boolean): boolean => (
  canEdit && data?.access?.can_edit_output !== false
);

export const canEditSalaryShare = (data: ITimesheetSalaryResponse | undefined, canEdit: boolean): boolean => (
  canEdit && data?.access?.can_edit_share !== false
);

/** Ключ вписанной доли при выработке одной суммой на бригаду (341) — как на сервере. */
export const BRIGADE_SHARE_KEY = '__brigade__';

/**
 * Суммы строки приглушены: бригада «Требует перерасчёта». Отдел — никогда: закрыт табель или нет, на экране не
 * помечается (решение 29.10.2026).
 */
export const isSalaryRowMuted = (
  data: ITimesheetSalaryResponse | undefined,
  row: ITimesheetSalaryRow | null,
): boolean => {
  if (!data || !row) return false;
  return data.kind === 'brigade' && data.state === 'stale';
};

/**
 * Подсказка «Суммы» (к выплате: начислено − удержания, без НДФЛ). Бригада — из чего она: «Доля 141 818,18 · КТУ 1,5 ·
 * 176 ч · удержано 3 500,00»; отдел — «К выплате (ФОТ)», посчитать нечем — без подсказки. Чего в сумме нет — в конце.
 */
export const salaryAmountTitle = (data: ITimesheetSalaryResponse, row: ITimesheetSalaryRow): string | undefined => {
  const parts: string[] = [];
  if (data.kind === 'brigade') {
    if (row.counted_hours === null) return undefined;
    if (row.share) parts.push(`Доля ${formatSalaryAmount(row.share)}`);
    parts.push(`КТУ ${formatKtu(row.ktu ?? '1.0')}`, `${String(row.counted_hours).replace('.', ',')} ч`);
    if (row.deducted && Number(row.deducted) > 0) parts.push(`удержано ${formatSalaryAmount(row.deducted)}`);
    if (data.state === 'fixed' && row.source === 'live') parts.push('нет в закрытом табеле — по данным портала');
    const missingObjects = row.share === null || row.share === undefined ? missingObjectsNote(data, row.employee_id) : null;
    if (missingObjects) parts.push(missingObjects);
  } else {
    if (row.payout_state === 'not_closed') return undefined;
    parts.push('К выплате (ФОТ)');
    if (row.deducted && Number(row.deducted) > 0) parts.push(`удержано ${formatSalaryAmount(row.deducted)}`);
  }
  const missing = calcMissingNote(row.missing ?? []);
  if (missing) parts.push(missing);
  return parts.join(' · ');
};

/**
 * Подсказка «Оклада» / «Переработки»: из скольких дней или часов («22 из 22 дн.», «2 ч»); строки нет (нет
 * переработки) или посчитать нечем — без подсказки.
 */
export const salaryLineTitle = (
  row: ITimesheetSalaryRow,
  line: IPayrollCalcLine | null | undefined,
): string | undefined => {
  if (row.payout_state === 'not_closed') return undefined;
  return (line ? calcLineDaysNote(line) : null) ?? undefined;
};

/** Подпись под суммой «Переработки»: часы будней и выходы сверх нормы («1 вых. · 2 ч»); у других строк — null. */
export const salaryOvertimeNote = (line: IPayrollCalcLine | null | undefined): string | null => (
  line?.code === 'overtime' ? calcLineDaysNote(line) : null
);

/** Первый месяц оклада по часам (сервер, payroll-salary-hours.ts). */
const SALARY_BY_HOURS_FROM = '2026-11';

/**
 * Подсказка столбца «Оклад»: до ноября 2026 — по дням, с ноября — по часам табеля, кроме сотрудников из «Справочника →
 * Расчёты по дням» (миграция 400): у них месяц по дням.
 */
export const salaryColumnTitle = (year: number, month: number): string => (
  `${year}-${String(month).padStart(2, '0')}` >= SALARY_BY_HOURS_FROM
    ? '«По трудовому договору»: оклад по часам табеля («Расчёты по дням» — по дням)'
    : '«По трудовому договору»: оклад по дням закрытого табеля'
);

/** Буквы вкладки «Зарплата», под которыми — часы дня: удалёнка, работа на больничном, учебный день. */
const SALARY_LETTER_LABELS: Partial<Record<TimesheetStatus, string>> = { remote: 'УУ', sick_worked: 'РБ', study_day: 'УД' };

export interface ISalaryLetterHours {
  label: string;
  hours: number;
  /** override — часы правки «УУ» (по ним же переработка), schedule — норма дня по графику. */
  source: 'override' | 'schedule';
}

/**
 * Часы под буквой во вкладке «Зарплата», целыми, как цифры в клетках: «УУ» с правкой часов — часы правки; иначе «УУ»,
 * «РБ», «УД» — норма дня по графику (ручные «УУ» часто с 0 ч). У студенческого графика 1С ставит за РБ/УД 8 ч (7 ч
 * в предпраздник) — здесь норма графика. Нормы нет (выходной по графику) — null, в клетке только буква.
 */
export const getSalaryLetterHours = (
  entry: Pick<TimesheetEntry, 'status' | 'hours_worked' | 'hours_overridden'> | null | undefined,
  normHours: number,
): ISalaryLetterHours | null => {
  const label = entry ? SALARY_LETTER_LABELS[entry.status] : undefined;
  if (!entry || !label) return null;
  const overrideHours = entry.status === 'remote' && entry.hours_overridden ? Math.round(entry.hours_worked ?? 0) : 0;
  if (overrideHours > 0) return { label, hours: overrideHours, source: 'override' };
  const hours = Math.round(normHours);
  return hours > 0 ? { label, hours, source: 'schedule' } : null;
};

const SALARY_ERROR_LABELS: Record<TimesheetSalaryErrorCode, string> = {
  no_schedule: 'нет графика',
  unknown_status: 'неизвестный статус дня',
  duplicate_day: 'день в двух подачах',
  object_config: 'не задан объект табелирования',
};

const formatDayMonth = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

export interface ISalaryStateNote {
  text: string;
  tone: 'muted' | 'ok' | 'warn' | 'error';
  title?: string;
}

/**
 * Пометка состояния сумм бригады — только предупреждения: ошибка расчёта и «Требует перерасчёта». Закрыт табель или
 * нет, не пишем (решение 29.10.2026, как у отделов).
 */
export const describeSalaryState = (data: ITimesheetSalaryResponse): ISalaryStateNote | null => {
  if (data.distribution === 'error' && data.errors.length > 0) {
    const first = data.errors[0];
    const more = data.errors.length > 1 ? ` (ещё ${data.errors.length - 1})` : '';
    return {
      text: `Ошибка: ${SALARY_ERROR_LABELS[first.code]} — ${formatTimesheetEmployeeName(first.full_name)}${more}`,
      tone: 'error',
      title: data.errors
        .map(error => `${formatTimesheetEmployeeName(error.full_name)}${error.date ? `, ${formatDayMonth(error.date)}` : ''}: `
          + SALARY_ERROR_LABELS[error.code])
        .join('\n'),
    };
  }
  if (data.state === 'stale') return { text: 'Требует перерасчёта — табель открыт', tone: 'warn' };
  return null;
};

/**
 * Почему вписанные доли не сходятся — коротко, для пометки рядом с «Выработкой»: «вписанные доли больше выработки на
 * 30 000,00», «КТУ по доле 2,41 больше 2,2 — Амонов А. М.».
 */
export const shareConflictText = (conflict: ITimesheetSalaryShareConflict): string => {
  const name = conflict.full_name ? formatTimesheetEmployeeName(conflict.full_name) : `№ ${conflict.employee_id ?? ''}`;
  switch (conflict.code) {
    case 'fixed_exceeds_output':
      return `вписанные доли больше выработки на ${formatSalaryAmount(conflict.amount ?? null)}`;
    case 'remainder_without_weight':
      return `остаток ${formatSalaryAmount(conflict.amount ?? null)} некому распределить`;
    case 'ktu_above_max':
      return conflict.ktu
        ? `КТУ по доле ${formatKtu(conflict.ktu)} больше 2,2 — ${name}`
        : `доля забирает весь остаток — ${name}`;
    case 'fixed_without_hours':
      return `доля вписана без часов на объекте — ${name}`;
  }
};

/** Конфликты вписанных долей ключа (объект или '__brigade__'). */
export const shareConflictsOf = (
  data: ITimesheetSalaryResponse,
  objectKey: string,
): ITimesheetSalaryShareConflict[] => (data.share_conflicts ?? []).filter(conflict => conflict.object_key === objectKey);

/**
 * Пометка объекта под полем «Выработка»: не внесена / некому распределить / вписанные доли не сходятся; внесена (или
 * сумма бригаде) — null.
 */
export const salaryObjectStateNote = (
  object: ITimesheetSalaryObject,
  conflicts: readonly ITimesheetSalaryShareConflict[] = [],
): string | null => {
  if (object.state === 'by_brigade') return null;
  if (object.state === 'no_output') return 'не внесена';
  if (object.state === 'nothing_to_distribute') return 'некому распределить — часов нет';
  if (object.state === 'share_conflict') {
    return conflicts.length > 0 ? `долей нет: ${conflicts.map(shareConflictText).join('; ')}` : 'вписанные доли не сходятся';
  }
  return null;
};

const decimalText = (value: number): string => String(Math.round(value * 100) / 100).replace('.', ',');

/**
 * Подсказка доли на объекте — из тех же целых весов, что расчёт (КТУ в сотых × минуты, 414): «228 000,00 × КТУ 1,56 ×
 * 10 ч / 38 (Σ КТУ × ч объекта) = 60 000,00». Выработки нет — «выработка не внесена»; часов нет — без подсказки.
 */
export const objectShareTitle = (
  object: ITimesheetSalaryObject,
  member: ITimesheetSalaryObjectMember,
): string | undefined => {
  if (object.state === 'by_brigade') return undefined;
  if (isFixedShare(member)) {
    const ktu = member.effective_ktu ? ` · КТУ ${formatKtu(member.effective_ktu)}` : '';
    return member.share === null ? 'Доля вписана вручную — не сходится с выработкой' : `Доля вписана вручную${ktu}`;
  }
  if (member.counted_minutes <= 0) return undefined;
  if (object.output_amount === null) return 'выработка не внесена';
  if (member.share === null || object.total_weight <= 0) return undefined;
  const ktu = decimalText(member.weight / member.counted_minutes / 100);
  const tail = ` × КТУ ${ktu} × ${decimalText(member.counted_minutes / 60)} ч`;
  const fixedTotal = objectFixedTotal(object);
  if (fixedTotal !== null) {
    // Есть вписанные доли: остальным делится выработка минус они, знаменатель — без вписанных.
    return `(${formatSalaryAmount(object.output_amount)} − вписанные ${formatSalaryAmount(fixedTotal)})${tail}`
      + ` / ${decimalText(object.total_weight / 6000)} (Σ КТУ × ч без вписанных) = ${formatSalaryAmount(member.share)}`;
  }
  return `${formatSalaryAmount(object.output_amount)}${tail}`
    + ` / ${decimalText(object.total_weight / 6000)} (Σ КТУ × ч объекта) = ${formatSalaryAmount(member.share)}`;
};

/** Доля вписана рублями (355). */
export const isFixedShare = (member: Pick<ITimesheetSalaryObjectMember, 'fixed_share'>): boolean => (
  member.fixed_share !== null && member.fixed_share !== undefined
);

/** Σ применённых вписанных долей объекта строкой; вписанных нет — null. */
export const objectFixedTotal = (object: ITimesheetSalaryObject): string | null => {
  const fixed = object.members.filter(member => isFixedShare(member) && member.share !== null);
  if (fixed.length === 0) return null;
  return (fixed.reduce((sum, member) => sum + Math.round(Number(member.share) * 100), 0) / 100).toFixed(2);
};

/** Значение поля «Доля»: вписанная, иначе посчитанная по формуле. */
export const shareFieldValue = (
  member: { fixed_share?: string | null; share?: string | null },
): string | null => member.fixed_share ?? member.share ?? null;

/**
 * Поле «Доли» у рабочего на объекте (выработка по объектам): edit — вписать/поправить (состав бригады, выработка
 * внесена, есть учтённые часы); clear — только стереть вписанную (без часов, ушёл из бригады); null — только показ.
 */
export const objectShareMode = (
  data: ITimesheetSalaryResponse,
  canEdit: boolean,
  object: ITimesheetSalaryObject,
  member: ITimesheetSalaryObjectMember,
): 'edit' | 'clear' | null => {
  if (!canEditSalaryShare(data, canEdit) || data.output_mode === 'brigade' || object.state === 'by_brigade') return null;
  const row = data.rows.find(item => item.employee_id === member.employee_id);
  if (row?.can_edit && object.output_amount !== null && member.counted_minutes > 0) return 'edit';
  return isFixedShare(member) && row?.can_clear_share ? 'clear' : null;
};

/** Поле «Доли» в «Итого по бригаде» — только при выработке одной суммой на бригаду (по объектам там Σ, только показ). */
export const totalShareMode = (
  data: ITimesheetSalaryResponse,
  canEdit: boolean,
  row: ITimesheetSalaryRow,
): 'edit' | 'clear' | null => {
  if (!canEditSalaryShare(data, canEdit) || data.output_mode !== 'brigade') return null;
  if (row.can_edit && data.brigade_output !== null && (row.counted_hours ?? 0) > 0) return 'edit';
  return row.fixed_share !== null && row.fixed_share !== undefined && row.can_clear_share ? 'clear' : null;
};

/**
 * Средняя в час, ₽/ч: сумма ÷ учтённые минуты. Это те же минуты, по которым считается доля и которые стоят в формуле
 * раздела «Зарплата»; они не зависят от экрана и настройки показа часов (столбец «Часы» — фактические, другие).
 * Только для показа: округление одно, до копейки, нигде не хранится. Суммы или минут нет — null; внесённый 0,00 — 0,00.
 */
export const averagePerHour = (amount: string | null | undefined, minutes: number): string | null => {
  if (amount === null || amount === undefined || minutes <= 0) return null;
  const cents = Math.round(Number(amount) * 100);
  return (Math.round((cents * 60) / minutes) / 100).toFixed(2);
};

/** Учтённые минуты всех рабочих на объекте. */
export const objectCountedMinutes = (object: ITimesheetSalaryObject): number => (
  object.members.reduce((sum, member) => sum + member.counted_minutes, 0)
);

/** Учтённые минуты сотрудника по всем объектам: сервер делит минуты дня между объектами без остатка, Σ = его итог. */
export const employeeCountedMinutes = (data: ITimesheetSalaryResponse, employeeId: number): number => (
  (data.objects ?? []).reduce((sum, object) => (
    sum + (object.members.find(member => member.employee_id === employeeId)?.counted_minutes ?? 0)
  ), 0)
);

/**
 * Средняя объекта: выработка ÷ учтённые минуты. Только если выработка распределена хотя бы одному рабочему: без долей
 * (не внесена, сумма бригаде, ошибка, нет учтённых часов) средней нет.
 */
export const objectAverage = (object: ITimesheetSalaryObject): string | null => (
  object.members.some(member => member.share !== null)
    ? averagePerHour(object.output_amount, objectCountedMinutes(object))
    : null
);

/** Средняя рабочего на объекте: его доля ÷ его учтённые минуты на нём. */
export const memberAverage = (member: ITimesheetSalaryObjectMember): string | null => (
  averagePerHour(member.share, member.counted_minutes)
);

/**
 * Средняя рабочего в «Итого по бригаде»: его доля по всем объектам ÷ его учтённые минуты. Долю считает сервер: объект без
 * внесённой выработки — доли и средней нет, частичную на фронте не складываем.
 */
export const rowAverage = (data: ITimesheetSalaryResponse, row: ITimesheetSalaryRow): string | null => (
  averagePerHour(row.share, employeeCountedMinutes(data, row.employee_id))
);

/** «11793,72 ч» — подпись; расчёт идёт по целым минутам. */
export const countedHoursLabel = (minutes: number): string => `${decimalText(minutes / 60)} ч`;

/** Подсказка средней из точных минут: «156 693,61 ÷ 308 учтённых ч (18480 мин)». */
export const averageTitle = (amount: string | null | undefined, minutes: number): string | undefined => (
  averagePerHour(amount, minutes) === null
    ? undefined
    : `${formatSalaryAmount(amount ?? null)} ÷ ${decimalText(minutes / 60)} учтённых ч (${minutes} мин)`
);

/** Объекты, где у сотрудника есть учтённые часы, а выработка не внесена, — «выработка не внесена: ЖК Stories». */
export const missingObjectsNote = (data: ITimesheetSalaryResponse, employeeId: number): string | null => {
  const names = (data.objects ?? [])
    .filter(object => object.output_amount === null && object.state !== 'by_brigade' && object.members.some(member => (
      member.employee_id === employeeId && member.counted_minutes > 0
    )))
    .map(object => object.object_name);
  return names.length > 0 ? `выработка не внесена: ${names.join(', ')}` : null;
};

/**
 * Часы сотрудника по дням на всех объектах — для строки «Итого по бригаде»: часы дня складываются по объектам точно,
 * округляет их показ (formatDayHours), как дневную клетку «По сотрудникам».
 */
export const totalDaysOfEmployee = (data: ITimesheetSalaryResponse, employeeId: number): Record<string, number> => {
  const total: Record<string, number> = {};
  for (const object of data.objects ?? []) {
    const member = object.members.find(item => item.employee_id === employeeId);
    if (!member) continue;
    for (const [date, hours] of Object.entries(member.days)) {
      total[date] = Math.round(((total[date] ?? 0) + hours) * 100) / 100;
    }
  }
  return total;
};

/** Часы клетки дня — целыми, как в сетке табеля (8,5 → «9», 0,42 → «0»); дня нет — пусто. */
export const formatDayHours = (hours: number | undefined): string => (
  hours === undefined ? '' : String(Math.round(hours))
);

/** «Часы» строки и групп — сумма видимых (округлённых) цифр по дням, как в сетке табеля. */
export const displayedHours = (days: Record<string, number>): number => (
  Object.values(days).reduce((sum, hours) => sum + Math.round(hours), 0)
);

/** Выработку на объекте без часов бригады можно только стереть. */
export const isOutputClearOnly = (object: ITimesheetSalaryObject): boolean => (
  object.members.length === 0 && object.output_amount !== null
);

/** «Итого по бригаде» (414) для показа: суммы — с сервера (копейки, только участники расчёта), здесь — подписи. */
export interface ISalaryTotalsView {
  share: string | null;
  amount: string | null;
  minutes: number;
  average: string | null;
  /** Почему Σ долей «—»: «выработка не внесена: ЖК Stories». */
  shareNote: string | null;
  /** Почему Σ «Сумм» «—». */
  amountNote: string | null;
  /** Выработка, не попавшая в доли (объект без учтённых часов): «1 000,00»; всё распределено — null. */
  undistributed: string | null;
}

const totalsShareNote = (data: ITimesheetSalaryResponse, missingObjects: readonly string[], minutes: number): string => {
  const conflicts = (data.share_conflicts ?? []).length > 0;
  if (data.distribution === 'error') return 'ошибка расчёта бригады';
  if (data.output_mode === 'brigade' && (data.brigade_output ?? null) === null) return 'выработка бригады не внесена';
  if (missingObjects.length > 0) return `выработка не внесена: ${missingObjects.join(', ')}`;
  if (conflicts) return 'вписанные доли не сходятся с выработкой';
  if (minutes <= 0) return 'нет учтённых часов бригады';
  return 'доля известна не у всех участников';
};

/** Итог бригады; у отдела и у старого бэкенда (нет totals) — null. Частичных сумм нет: неизвестна хоть одна — «—». */
export const salaryTotalsView = (data: ITimesheetSalaryResponse): ISalaryTotalsView | null => {
  const totals = data.totals;
  if (!totals) return null;
  const shareNote = totals.share === null
    ? totalsShareNote(data, totals.missing_objects, totals.counted_minutes)
    : null;
  const amountNote = totals.amount !== null
    ? null
    : (shareNote ?? 'к выплате известна не у всех участников');
  const left = totals.share !== null && data.output_amount !== null
    ? Math.round(Number(data.output_amount) * 100) - Math.round(Number(totals.share) * 100)
    : 0;
  return {
    share: totals.share,
    amount: totals.amount,
    minutes: totals.counted_minutes,
    average: averagePerHour(totals.share, totals.counted_minutes),
    shareNote,
    amountNote,
    undistributed: left !== 0 ? formatSalaryAmount((left / 100).toFixed(2)) : null,
  };
};

/** Строки бригады по ФИО: для «Итого» и порядка рабочих в группах. */
export const sortSalaryRows = (rows: readonly ITimesheetSalaryRow[]): ITimesheetSalaryRow[] => (
  [...rows].sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? '', 'ru') || a.employee_id - b.employee_id)
);
