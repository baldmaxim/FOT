/**
 * Экраны вкладки «Выплаты» раздела «Зарплата» (?view=) и сотрудник вкладки «Подробно».
 */
import type { IPayrollTermsRow, PayrollDepartmentGroup } from '../services/payrollService';

export type PaymentsView = 'terms' | 'details' | 'calc';

export interface IPaymentsViewOption {
  key: PaymentsView;
  label: string;
}

/** «Подробно» — карточка сотрудника из «Условий оплаты»: тот же ключ /salary/terms, место сразу за списком. */
const TERMS_VIEWS: IPaymentsViewOption[] = [
  { key: 'terms', label: 'Условия оплаты' },
  { key: 'details', label: 'Подробно' },
];

const CALC_VIEWS: IPaymentsViewOption[] = [{ key: 'calc', label: 'Расчёты' }];

/** Экраны по правам — в порядке переключателя. */
export const paymentsViewOptions = (canTerms: boolean, canCalc: boolean): IPaymentsViewOption[] => [
  ...(canTerms ? TERMS_VIEWS : []),
  ...(canCalc ? CALC_VIEWS : []),
];

/** Экран из ?view=, если он доступен по правам; иначе первый доступный. */
export const resolvePaymentsView = (
  requested: string | null,
  options: readonly IPaymentsViewOption[],
): PaymentsView => options.find(option => option.key === requested)?.key ?? options[0]?.key ?? 'terms';

/** Клик по строке: тот же сотрудник — прежняя карточка с введёнными значениями, другой — новая. */
export const openPayrollDetails = (current: IPayrollTermsRow | null, row: IPayrollTermsRow): IPayrollTermsRow => (
  current?.employee_id === row.employee_id ? current : row
);

/**
 * Условия сотрудников изменились (сохранение карточки): карточка одного из них закрывается —
 * её форма собрана до изменения. Карточку другого сотрудника результат не трогает.
 */
export const dropPayrollDetails = (
  current: IPayrollTermsRow | null,
  changedEmployeeIds: readonly number[],
): IPayrollTermsRow | null => (current && changedEmployeeIds.includes(current.employee_id) ? null : current);

/** Сотрудник, открытый в «Подробно» кликом в «Условиях оплаты», — «Расчёты» показывают только его. */
export interface ICalcFocus {
  employeeId: number;
  fullName: string | null;
}

export interface ICalcViewFilters {
  /** Только этот сотрудник — по id, тёзки не попадают. */
  employeeId?: number;
  search: string;
  departmentId: string;
}

/**
 * Фильтры «Расчётов»: открыта карточка — его ФИО в поиске (видно, кто отобран), «Все отделы» и id; иначе — общие с
 * «Условиями оплаты» поиск и отдел. Снимается правкой поиска или отдела на «Расчётах» (крестик — общая таблица).
 */
export const calcViewFilters = (focus: ICalcFocus | null, search: string, departmentId: string): ICalcViewFilters => (
  focus ? { employeeId: focus.employeeId, search: focus.fullName ?? '', departmentId: '' } : { search, departmentId }
);

/** Объект «Свода» в поле «Все объекты»: имя хранится — выбранный объект виден по имени и вне нового списка. */
export interface ICalcObject {
  key: string;
  name: string;
}

/**
 * Фильтры сверх отдела: группа отделов из списка «Все отделы» (ИТР / Рабочие — по отделу, выбирается вместо отдела;
 * общая у «Условий оплаты» и «Расчётов») и объект месяца, как в «Своде» (только «Расчёты»). null — «Все».
 */
export interface ICalcMonthFilter {
  group: PayrollDepartmentGroup | null;
  object: ICalcObject | null;
}

export const EMPTY_CALC_MONTH_FILTER: ICalcMonthFilter = { group: null, object: null };

/** Открыта карточка — «Расчёты» только этого сотрудника: группа и объект, как и отдел, — «Все». */
export const calcMonthFilterOf = (focus: ICalcFocus | null, filter: ICalcMonthFilter): ICalcMonthFilter => (
  focus ? EMPTY_CALC_MONTH_FILTER : filter
);

/** Вкладка карточки сотрудника раздела «Зарплата». */
export type PayrollCardTab = 'terms' | 'history' | 'settlements';

/** Что выбрано в карточке «Подробно»: месяцы (null — по умолчанию) и вкладка. */
export interface IPayrollCardView {
  months: string[] | null;
  tab: PayrollCardTab;
}

interface IPayrollReturnBase {
  employeeId: number;
  card: IPayrollCardView;
  search: string;
  departmentId: string;
  calcFocus: ICalcFocus | null;
  /** Нет у записей, сделанных до фильтров группы и объекта. */
  calcMonthFilter?: ICalcMonthFilter;
}

/** Возврат с карточки посещаемости в «Подробно». Запись без screen (до 16.11.2026) — тоже она. */
export interface IPayrollDetailsReturn extends IPayrollReturnBase {
  screen: 'details';
}

/** Возврат из табеля на «Расчёты» с окном сотрудника. Месяцы «Расчётов» обязательны: за них ищем его строку. */
export interface IPayrollCalcReturn extends IPayrollReturnBase {
  screen: 'calc';
  calcMonths: string[];
}

/**
 * Что показать при возврате с карточки посещаемости или из табеля. Лежит в записи истории браузера, поэтому сумм
 * здесь нет: строку сотрудника заново запрашивают с сервера.
 */
export type PayrollReturn = IPayrollDetailsReturn | IPayrollCalcReturn;

const DEPARTMENT_GROUPS: readonly PayrollDepartmentGroup[] = ['itr', 'worker'];

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Непустой список месяцев YYYY-MM; любой чужой элемент — null. */
const readMonthList = (value: unknown): string[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  const valid = value.filter((month): month is string => typeof month === 'string' && MONTH_PATTERN.test(month));
  return valid.length === value.length ? valid : null;
};

const readCardView = (value: unknown): IPayrollCardView | null => {
  if (!isRecord(value)) return null;
  const { months, tab } = value;
  if (tab !== 'terms' && tab !== 'history' && tab !== 'settlements') return null;
  if (months === null) return { months: null, tab };
  const valid = readMonthList(months);
  return valid ? { months: valid, tab } : null;
};

/** undefined — поля нет (старая запись); null — поле есть, но не такое. */
const readMonthFilter = (value: unknown): ICalcMonthFilter | null | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { object } = value;
  // Запись до 09.11.2026: группа «Офис» с тех пор влита в «ИТР».
  const group = value.group === 'office' ? 'itr' : value.group;
  if (group !== null && !DEPARTMENT_GROUPS.includes(group as PayrollDepartmentGroup)) return null;
  if (object === null) return { group: group as PayrollDepartmentGroup | null, object: null };
  if (!isRecord(object) || typeof object.key !== 'string' || typeof object.name !== 'string') return null;
  return { group: group as PayrollDepartmentGroup | null, object: { key: object.key, name: object.name } };
};

/** Запись истории браузера → что показать при возврате; любое несоответствие — null целиком. */
export const readPayrollReturn = (state: unknown): PayrollReturn | null => {
  if (!isRecord(state) || !isRecord(state.payrollReturn)) return null;
  const { employeeId, card, search, departmentId, calcFocus, calcMonthFilter, screen, calcMonths } = state.payrollReturn;
  if (typeof employeeId !== 'number' || !Number.isSafeInteger(employeeId) || employeeId <= 0) return null;
  if (typeof search !== 'string' || typeof departmentId !== 'string') return null;
  const cardView = readCardView(card);
  if (!cardView) return null;
  const monthFilter = readMonthFilter(calcMonthFilter);
  if (monthFilter === null) return null;
  let focus: ICalcFocus | null = null;
  if (calcFocus !== null) {
    if (!isRecord(calcFocus) || calcFocus.employeeId !== employeeId) return null;
    const { fullName } = calcFocus;
    if (fullName !== null && typeof fullName !== 'string') return null;
    focus = { employeeId, fullName };
  }
  // Группа и отдел — одно поле, выбор одного снимает другое. Запись прежнего фронта могла нести оба: поле показывает
  // группу — отбор тоже только по ней, без пересечения с отделом.
  const base: IPayrollReturnBase = {
    employeeId,
    card: cardView,
    search,
    departmentId: monthFilter?.group ? '' : departmentId,
    calcFocus: focus,
    ...(monthFilter ? { calcMonthFilter: monthFilter } : {}),
  };
  if (screen === 'calc') {
    const months = readMonthList(calcMonths);
    return months ? { ...base, screen: 'calc', calcMonths: months } : null;
  }
  return screen === undefined || screen === 'details' ? { ...base, screen: 'details' } : null;
};

/** Карточка посещаемости: календарь на последнем из выбранных месяцев. */
export const employeeCardPath = (employeeId: number, months: readonly string[]): string => {
  const last = [...months].sort().at(-1);
  return last ? `/employees/${employeeId}?date=${last}-01` : `/employees/${employeeId}`;
};

/** Табель сотрудника из окна «Расчётов»: «По сотруднику», последний из месяцев «Расчётов», весь месяц. */
export const employeeTimesheetPath = (employeeId: number, months: readonly string[]): string => {
  const params = new URLSearchParams({ mode: 'employee', emp: String(employeeId) });
  const last = [...months].sort().at(-1);
  if (last) params.set('month', last);
  params.set('half', 'FULL');
  return `/timesheet?${params.toString()}`;
};

/** «Расчёты» — куда ведёт «← Зарплата» табеля, если записи истории позади нет. */
export const PAYROLL_CALC_PATH = '/salary?tab=payments&view=calc';

/**
 * Возврат из табеля в окно «Расчётов»: лежит в записи истории табеля (location.state.payrollBack). Чья запись (userId)
 * и чей табель (employeeId) — кнопка «← Зарплата» только у того же входа и в табеле того же сотрудника.
 */
export interface IPayrollTimesheetBack {
  userId: string;
  employeeId: number;
  payrollReturn: IPayrollCalcReturn;
}

/** location.state табеля → возврат в «Расчёты»; любое несоответствие — null. */
export const readPayrollTimesheetBack = (state: unknown): IPayrollTimesheetBack | null => {
  if (!isRecord(state) || !isRecord(state.payrollBack)) return null;
  const { userId, employeeId, payrollReturn } = state.payrollBack;
  if (typeof userId !== 'string' || userId === '') return null;
  const parsed = readPayrollReturn({ payrollReturn });
  if (!parsed || parsed.screen !== 'calc' || parsed.employeeId !== employeeId) return null;
  return { userId, employeeId: parsed.employeeId, payrollReturn: parsed };
};

interface IPayrollBackCheck {
  back: IPayrollTimesheetBack | null;
  profileId: string | null | undefined;
  /** Ключи раздела «Зарплата» (/salary/terms и /salary/payments): их даёт только список payroll_section_access. */
  canPayroll: boolean;
  isEmployeeMode: boolean;
  /** Сотрудник «По сотруднику» из адреса табеля. */
  employeeId: number | null;
}

/** Показать «← Зарплата»: тот же вход, есть права «Зарплаты», табель «По сотруднику» того же сотрудника. */
export const isPayrollBackActive = ({ back, profileId, canPayroll, isEmployeeMode, employeeId }: IPayrollBackCheck): boolean => (
  back !== null
  && canPayroll
  && isEmployeeMode
  && typeof profileId === 'string'
  && back.userId === profileId
  && back.employeeId === employeeId
);
