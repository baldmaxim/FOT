/** Строка «Истории действий» для смены графика сотрудника (EMPLOYEE_SCHEDULE_CHANGED). */

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const ruDate = (iso: string | null): string => {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
};

const scheduleLabel = (name: unknown, isDefault: unknown): string => {
  const label = `«${str(name) ?? 'график не найден'}»`;
  return isDefault === true ? `${label} (по умолчанию)` : label;
};

const findRow = (rows: unknown, id: string | null): Record<string, unknown> | null => {
  if (!id || !Array.isArray(rows)) return null;
  const found = rows.find(row => row !== null && typeof row === 'object' && (row as { id?: unknown }).id === id);
  return (found as Record<string, unknown> | undefined) ?? null;
};

const describeFix = (details: Record<string, unknown>): string => {
  const id = str(details.assignment_id);
  const before = findRow(details.before, id);
  const after = findRow(details.after, id);
  const parts: string[] = [];
  if (before && after && before.effective_from !== after.effective_from) {
    parts.push(`с ${ruDate(str(before.effective_from))} → с ${ruDate(str(after.effective_from))}`);
  }
  if (before && after && before.anchor_date !== after.anchor_date) {
    parts.push(`якорь ${ruDate(str(before.anchor_date)) || '—'} → ${ruDate(str(after.anchor_date)) || '—'}`);
  }
  const schedule = scheduleLabel(details.to_schedule_name, details.to_is_default);
  return `${schedule}: ${parts.length > 0 ? parts.join(', ') : 'даты исправлены'}`;
};

export const formatScheduleChangeDetails = (details: Record<string, unknown>): string => {
  const employeeId = details.employee_id;
  const fio = str(details.employee_full_name)
    ?? (employeeId !== null && employeeId !== undefined ? `сотрудник #${String(employeeId)}` : '');
  const operation = str(details.operation);
  const date = ruDate(str(details.date));
  const from = scheduleLabel(details.from_schedule_name, details.from_is_default);
  const to = scheduleLabel(details.to_schedule_name, details.to_is_default);

  let text: string;
  if (operation === 'fix') {
    text = describeFix(details);
  } else if (operation === 'delete') {
    text = `удалена запись ${from}, с ${date} — ${to}`;
  } else {
    text = `${from} → ${to} с ${date}`;
  }

  const brigades = Array.isArray(details.brigade_names)
    ? details.brigade_names.map(String).filter(Boolean)
    : [];
  if (brigades.length > 0) text += ` (бригада ${brigades.map(name => `«${name.trim()}»`).join(', ')})`;

  return fio ? `${fio}: ${text}` : text;
};

/* ─── Шаблон графика: создан / изменён / в архив (WORK_SCHEDULE_*) ─────────────────────────────── */

const TEMPLATE_FIELD_LABELS: Record<string, string> = {
  name: 'название',
  schedule_type: 'тип',
  work_start: 'начало',
  work_end: 'конец',
  work_hours: 'часы дня',
  work_days: 'дни недели',
  office_days: 'офисные дни',
  day_overrides: 'особые дни недели',
  lunch_minutes: 'обед, мин',
  respects_holidays: 'праздники РФ',
  pattern_type: 'вид',
  expected_saturdays_per_month: 'субботы в месяц',
  expected_sundays_per_month: 'воскресенья в месяц',
  full_day_threshold_minutes: 'порог полного дня, мин',
  weekend_full_day_threshold_minutes: 'порог выхода в выходной, мин',
  cycle_length: 'длина цикла',
  cycle_days: 'рабочие дни цикла',
  anchor_date: 'первый день цикла',
  is_default: 'по умолчанию',
  late_threshold_minutes: 'порог опоздания, мин',
};

const PATTERN_LABELS: Record<string, string> = {
  cycle: 'цикл',
  dates: 'по датам',
  custom: 'произвольный',
  '5+0': '5/2',
  '5+2': '5/2 + субботы',
  '6+0': '6/1',
};

const DATES_SHOWN = 10;

/** Рабочие слоты цикла номерами с 1: «1, 2, 4 из 28». */
const cycleWorkSlots = (value: unknown): string => {
  if (!Array.isArray(value)) return '—';
  const work = value
    .map((slot, index) => (slot && typeof slot === 'object' && Number((slot as { work_hours?: unknown }).work_hours) > 0 ? index + 1 : null))
    .filter((index): index is number => index !== null);
  return `${work.length > 0 ? work.join(', ') : 'нет'} из ${value.length}`;
};

const formatTemplateValue = (field: string, value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (field === 'cycle_days') return cycleWorkSlots(value);
  if (field === 'pattern_type') return PATTERN_LABELS[String(value)] ?? String(value);
  if (field === 'anchor_date') return ruDate(String(value));
  if (field === 'work_start' || field === 'work_end') return String(value).slice(0, 5);
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'object') return 'изменены';
  return String(value);
};

const formatDateList = (dates: string[]): string => {
  const shown = dates.slice(0, DATES_SHOWN).map(ruDate).join(', ');
  return dates.length > DATES_SHOWN ? `${shown} и ещё ${dates.length - DATES_SHOWN}` : shown;
};

const describeDateDays = (value: unknown): string[] => {
  if (!value || typeof value !== 'object') return [];
  const { added, removed } = value as { added?: unknown; removed?: unknown };
  const parts: string[] = [];
  const addedDates = Array.isArray(added) ? added.map(String) : [];
  const removedDates = Array.isArray(removed) ? removed.map(String) : [];
  if (addedDates.length > 0) parts.push(`рабочие даты + ${formatDateList(addedDates)}`);
  if (removedDates.length > 0) parts.push(`рабочие даты − ${formatDateList(removedDates)}`);
  return parts;
};

/** Строка «Истории действий» для шаблона графика: создан, изменён (было → стало), в архив. */
export const formatScheduleTemplateDetails = (action: string, details: Record<string, unknown>): string => {
  const name = `«${str(details.schedule_name) ?? 'без названия'}»`;
  if (action === 'WORK_SCHEDULE_ARCHIVED') return `${name} — в архив`;
  if (action === 'WORK_SCHEDULE_CREATED') {
    const values = (details.values ?? {}) as Record<string, unknown>;
    const pattern = formatTemplateValue('pattern_type', values.pattern_type);
    return [`${name} создан (${pattern})`, ...describeDateDays(details.date_days)].join('; ');
  }
  const changes = (details.changes ?? {}) as Record<string, { from?: unknown; to?: unknown }>;
  const parts = Object.entries(changes).map(([field, change]) =>
    `${TEMPLATE_FIELD_LABELS[field] ?? field}: ${formatTemplateValue(field, change?.from)} → ${formatTemplateValue(field, change?.to)}`);
  parts.push(...describeDateDays(details.date_days));
  const count = typeof details.employees_count === 'number' ? ` (сотрудников: ${details.employees_count})` : '';
  return `${name}${count}: ${parts.length > 0 ? parts.join('; ') : 'изменён'}`;
};
