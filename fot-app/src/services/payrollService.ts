import { apiClient } from '../api/client';
import type { IPayrollCardExport } from '../utils/payrollCardExport';
import { createSerialRunner } from '../utils/serialRunner';
import type { IPayrollSettlementRow } from './payrollSettlementsService';
import type {
  IDeductionSubkind,
  IDeductionSubkindsApi,
  IPlannedDeduction,
  IStaffDeduction,
  IStaffDeductionKind,
} from './staffDeductionService';

/** Категория персонала — по отделу сотрудника (её ставит сервер); на расчёт не влияет. */
export type StaffCategory = 'office' | 'itr' | 'worker';
/** Группа «Расчётов» в списке «Все отделы»: ИТР (ЛИНИЯ, остальные СУ-10, ИТР СМ) или Рабочие (бригады, рабочие СМ). */
export type PayrollDepartmentGroup = 'itr' | 'worker';
/** Вид оплаты: «по графику» (оклад) или «по часам». */
export type PayrollCalcType = 'salary' | 'hourly';
/** Тип договора (миграция 352): трудовой или ГПХ. Пометка, на расчёт не влияет. */
export type ContractType = 'labor' | 'gph';

export const STAFF_CATEGORY_LABELS: Record<StaffCategory, string> = {
  office: 'Офис',
  itr: 'ИТР на объектах',
  worker: 'Рабочие',
};

export const CALC_TYPE_LABELS: Record<PayrollCalcType, string> = {
  salary: 'По графику (оклад)',
  hourly: 'По часам',
};

export const CONTRACT_TYPE_LABELS: Record<ContractType, string> = {
  labor: 'Трудовой',
  gph: 'ГПХ',
};

/** Выплачено сотруднику за месяц: начислено минус удержано («К выплате» месяца). */
export interface IPayrollMonthlyAccrual {
  /** YYYY-MM. */
  month: string;
  /** Выплачено за месяц, ₽ (NUMERIC может прийти строкой); null — нет данных. */
  amount: string | number | null;
}

/** Перечислено по ведомостям выплаты 1С за месяцы по исходному «Способу выплаты», NUMERIC строкой. */
export interface IPayrollCardPayoutByMethod {
  method: string;
  amount: string;
}

/** «Удержания (ФОТ)» по виду «Справочника» за месяцы, NUMERIC строкой. */
export interface IPayrollCalcDeductionByKind {
  kind_id: number;
  kind: string;
  amount: string;
}

/** Почему месяц посчитан не полностью (сервер, payroll-calc-columns.service). */
export type PayrollCalcColumnsIssue =
  | 'hourly' | 'no_terms' | 'no_norm' | 'no_days' | 'brigade_output' | 'brigade_no_hours' | 'brigade_error'
  | 'unknown_amount';

/**
 * Столбцы «Расчётов» по расчёту ФОТ за выбранные месяцы: суммы закрытых и предварительно посчитанных месяцев
 * (NUMERIC строкой; null — суммы нет ни в одном), незакрытые и неполные месяцы. rate — оклад или ставка на as_of,
 * не суммируется.
 */
export interface IPayrollCalcColumns {
  rate: { amount: string; calc_type: PayrollCalcType; as_of: string } | null;
  timesheet: string | null;
  overtime: string | null;
  /** Из чего переработка: выходы в выходные сверх нормы и часы в будни по корректировкам (сверх 8 ч). */
  overtime_days: number;
  overtime_hours: number;
  travel: string | null;
  /** Отпускные и больничные — суммы 1С в расчёте ФОТ; нет поля — старый бэкенд. */
  vacation?: string | null;
  sick_leave?: string | null;
  housing: string | null;
  housing_kinds: Array<'apartment' | 'dormitory'>;
  supplements: string | null;
  /** Из доплат: плановая (по дням оклада) и разовая; нет поля — старый бэкенд (у «Доплат» нет «+»). */
  supplements_planned?: string | null;
  supplements_one_time?: string | null;
  /** Выходное пособие и компенсация отпуска из документа увольнения 1С (API) — составляющие «Доплат» и «Отпускных». */
  supplements_severance?: string | null;
  vacation_compensation?: string | null;
  deductions: string | null;
  /** Удержания по видам «Справочника», по названию вида; нет поля — старый бэкенд. */
  deductions_by_kind?: IPayrollCalcDeductionByKind[];
  /**
   * К выплате: начислено − удержано, без НДФЛ — как «Сумма» во вкладке «Табель → Зарплата»; null — посчитанных
   * месяцев нет или итог хоть одного неизвестен (сумму строки ФОТ не посчитал).
   */
  net: string | null;
  /** Месяцы ГПХ (YYYY-MM): «Сумма» месяца — ведомости выплаты 1С, а не расчёт ФОТ. Нет у старого бэкенда. */
  gph_paid_months?: string[];
  /** Табель не закрыт и суммы нет (1-е число текущего месяца). */
  open_months: string[];
  /**
   * Табель не закрыт — посчитано предварительно по живому табелю по as_of (YYYY-MM-DD) включительно; суммы уже в
   * столбцах. Нет поля — старый бэкенд.
   */
  preliminary?: Array<{ month: string; as_of: string }>;
  incomplete: Array<{ month: string; reasons: PayrollCalcColumnsIssue[] }>;
}

/** Ответ calcColumns: столбцы ФОТ по сотрудникам порции. */
export interface IPayrollCalcColumnsResult {
  available: boolean;
  rows: Array<{
    employee_id: number;
    calc: IPayrollCalcColumns | null;
    /** Взаиморасчёты (миграция 416); нет у старого бэкенда. */
    settlement?: IPayrollSettlementRow | null;
  }>;
}

/** Столбцы ФОТ строки ещё считаются (pending) или расчёт не удался (error); нет поля — готово. Только на фронте. */
export type PayrollCalcStatus = 'pending' | 'error';

/** Вид удержания 1С (статья «Оплачено»). */
export type Deduction1cKind = 'loan_repayment' | 'writ_deduction' | 'third_party' | 'bank_fees';
/** Документ 1С, которым удержано. */
export type Deduction1cSource = 'salary' | 'bonus' | 'dismissal' | 'vacation' | 'sick_leave' | 'other';
export type Deduction1cSkipReason =
  | 'before_counted_from' | 'unmatched' | 'organization_mismatch' | 'gph' | 'already_in_payout' | 'unknown_source';
/** Что мешает отдать остаток: нет снимка, строка без сотрудника/другой организации, документ «прочее», дубль с ФОТ. */
export type Deduction1cIssue = 'pending' | 'unmatched' | 'unknown_source' | 'duplicate';

export interface IDeduction1cLine {
  month: string;
  organization_inn: string;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
  counted: boolean;
  skip_reason: Deduction1cSkipReason | null;
}

/** Удержания 1С сотрудника за месяцы (миграция 413). */
export interface IDeductions1cInfo {
  /** Всё, что пришло из 1С, справочно. */
  source: string | null;
  issues: Deduction1cIssue[];
  duplicates: Array<{ month: string; kinds: Deduction1cKind[] }>;
  lines: IDeduction1cLine[];
}

export interface IPayrollTermsRow {
  /** «Расчёты» за месяцы: 'fired' — уволенный, под ФИО подпись с dismissal_date (YYYY-MM-DD). Нет у старого бэкенда. */
  employment_status?: string | null;
  dismissal_date?: string | null;
  employee_id: number;
  full_name: string | null;
  tab_number: string | null;
  department_id: string | null;
  department_name: string | null;
  position_name: string | null;
  /** График, действующий на дату выборки (личный или по умолчанию). */
  schedule_name: string | null;
  /** null — условий на выбранную дату нет: такой сотрудник не попадёт в расчёт. */
  terms_id: number | null;
  /**
   * Категория по табелю на сейчас (сервер): объект «Офис» — офис, рабочий табеля — рабочие, ЛИНИЯ и
   * ЛИНИЯ-Общестрой — ИТР, остальные — офис. Не выбирается; по ней «Проезд».
   */
  category: StaffCategory;
  calc_type: PayrollCalcType | null;
  monthly_salary: string | number | null;
  hourly_rate: string | number | null;
  /** Премиальная часть, ₽/мес. */
  bonus_amount: string | number | null;
  /** Компенсация проживания, ₽/мес. */
  housing_compensation: string | number | null;
  /** Компенсации проезда и связи, ₽/мес. Проезд условий — только у бригадника (in_brigade), иначе — travel_rate. */
  travel_compensation?: string | number | null;
  communication_compensation?: string | number | null;
  /** Тип договора (миграция 352); null — условий нет, поля нет у старого бэкенда. */
  contract_type?: ContractType | null;
  /**
   * ГПХ для пометки под ФИО и «Только ГПХ»: «Расчёты» — хоть в одном выбранном месяце, «Условия оплаты» — на дату.
   * Нет у старого бэкенда — тогда по contract_type (isPayrollGphRow).
   */
  is_gph?: boolean;
  /**
   * Проезд (миграция 324): ставка «Проезд» за месяц даты выборки, NUMERIC строкой; null — не задана. Положен ли
   * сотруднику — по категории и travel_stopped (travelAllowance). Нет у старого бэкенда.
   */
  travel_rate?: string | null;
  /** В месяце даты выборки есть день «Без проезда». */
  travel_stopped?: boolean;
  /**
   * Отдел строки — бригада (01.12.2026): проезд — проставленный в условиях (travel_compensation), не ставка
   * «Справочника»; в окне его вводят. Нет у старого бэкенда — как раньше.
   */
  in_brigade?: boolean;
  staff_units: string | number | null;
  effective_from: string | null;
  effective_to: string | null;
  /**
   * «Выплачено» по месяцам. Список присылает «Оплачено» 1С; «Условия оплаты» заменяют их ответом termsPayouts (месяц
   * из 1С, иначе расчёт ФОТ, решение 09.11.2026), когда порция посчитана. Без поля ячейка «Выплачено» — «—».
   */
  payouts?: IPayrollMonthlyAccrual[] | null;
  /** «Условия оплаты»: расчёт «Выплачено» порции ещё идёт или не удался — в payouts пока суммы 1С из списка. */
  payouts_status?: PayrollCalcStatus;
  /**
   * «Расчёты» (список с paidMonths) — суммы «Оплачено» за месяцы, ₽, NUMERIC строкой; null — сумм нет («—»).
   * Итог «Начислено»; «К выплате» — он минус paid_deductions_total, как в «Своде».
   */
  paid_total?: string | null;
  /** Итог «Удержано», NUMERIC строкой; «0.00» — суммы есть и дают ноль. */
  paid_deductions_total?: string | null;
  /** Статьи «Удержано» по месяцам — для окна удержаний. */
  paid_deductions?: IPayrollPaidAmount[] | null;
  /**
   * «Расчёты»: перерасчёт за прошлый период из 1С за месяцы, NUMERIC строкой; null — нет. Отпускные и больничные
   * сервер ещё присылает (paid_vacation, paid_sick_leave) для старых вкладок — экран берёт их из расчёта ФОТ.
   */
  paid_recalc_prev?: string | null;
  /** Только при paid_months: прямые выплаты ФСС (СФР) за месяцы, на руки; справочно, в «Сумму» и «Остаток» не входят. */
  fss_payments?: string | null;
  /**
   * Только при paid_months: «ФСС в ЗП» — строки реестров ФСС с галочкой «Отражать в ЗП» по месяцу отражения (миграция
   * 411), NUMERIC строкой; вычитается из «Остатка к выплате», в «Сумму» не входит. null — нет; нет у старого бэкенда.
   */
  fss_salary?: string | null;
  /**
   * Только при paid_months: удержания 1С (займ, исп. документ, третье лицо, банк. издержки; миграция 413), учтённые в
   * «Остатке к выплате», NUMERIC строкой; строк из 1С нет — null; нет у старого бэкенда.
   */
  deductions_1c?: string | null;
  /** Что пришло из 1С, почему не учтено и что мешает отдать остаток; ничего — null. */
  deductions_1c_info?: IDeductions1cInfo | null;
  /** «Расчёты»: перечислено по ведомостям 1С за месяцы, по способам выплаты; null — ведомостей нет. */
  card_payouts_by_method?: IPayrollCardPayoutByMethod[] | null;
  /** «Расчёты»: столбцы по расчёту ФОТ закрытого табеля; нет поля — сервер не считал (старый бэкенд, «весь период»). */
  calc?: IPayrollCalcColumns | null;
  /** «Расчёты»: состояние отдельного расчёта ФОТ строки (calcColumns). */
  calc_status?: PayrollCalcStatus;
  /** «Расчёты»: «Перерасчёт», «Сальдо на начало» и состав «Остатка» (миграция 416) — тем же запросом, что calc. */
  settlement?: IPayrollSettlementRow | null;
  /**
   * Скоуп правки этого сотрудника (сервер проверит то же при сохранении).
   * Может отсутствовать у старого бэкенда — тогда считаем «можно», решит сервер.
   */
  can_edit?: boolean;
}

/** Ответ termsPayouts: месяцы окна (YYYY-MM) и суммы по сотрудникам, NUMERIC строкой. */
export interface IPayrollTermsPayoutsResult {
  months: string[];
  rows: Array<{ employee_id: number; payouts: Array<{ month: string; amount: string }> }>;
}

export interface IPayrollTermsHistoryRow {
  id: number;
  employee_id: number;
  staff_category: StaffCategory;
  calc_type: PayrollCalcType;
  monthly_salary: string | number | null;
  hourly_rate: string | number | null;
  bonus_amount: string | number | null;
  housing_compensation: string | number | null;
  travel_compensation: string | number | null;
  communication_compensation: string | number | null;
  staff_units: string | number;
  effective_from: string;
  effective_to: string | null;
  change_reason: string | null;
  order_number: string | null;
  order_date: string | null;
  note: string | null;
  created_at: string;
}

/** Действующая плановая доплата сотрудника (миграция 369): сумма ₽/мес — NUMERIC строкой, даты YYYY-MM-DD. */
export interface IEmployeePlannedSupplement {
  id: number;
  amount: string;
  date_from: string;
  /** null — бессрочно. */
  date_to: string | null;
  comment: string | null;
}

export interface IAssignTermsPayload {
  calc_type: PayrollCalcType;
  monthly_salary?: number;
  hourly_rate?: number;
  /** Не передано — сумма не задана (прежнее значение очищается). */
  bonus_amount?: number;
  housing_compensation?: number;
  /** Проезд бригадника, ₽/мес: null — снять; не передано — как у прежних условий (не бригадник, прежний клиент). */
  travel_compensation?: number | null;
  communication_compensation?: number;
  staff_units?: number;
  /**
   * Не передано — как у прежних условий. Округление оклада (миграция 331) клиент не шлёт: признак ставит скрипт
   * по ЗУП, сервер переносит его из прежних условий.
   */
  contract_type?: ContractType;
  effective_from: string;
}

/** Изменение оклада / ставки. Суммы — текстом NUMERIC; разница — только при том же виде оплаты. */
export interface ISalaryChange {
  effective_from: string;
  /** null — действует по сей день. */
  effective_to: string | null;
  calc_type: PayrollCalcType;
  amount: string;
  /** Премия ₽/мес; null — не задана. */
  bonus: string | null;
  /** Оклад + премия; у почасовой — null. */
  total: string | null;
  prev_calc_type: PayrollCalcType | null;
  /** Договор записи и прежний; null — записи раньше нет. Нет у старого бэкенда. */
  contract_type?: ContractType;
  prev_contract_type?: ContractType | null;
  prev_amount: string | null;
  prev_bonus: string | null;
  prev_total: string | null;
  /** Проживание и проезд ₽/мес и прежние (17.12.2026); null — не заданы. Нет у старого бэкенда. */
  housing?: string | null;
  travel?: string | null;
  prev_housing?: string | null;
  prev_travel?: string | null;
  /** У оклада — разница итога (оклад + премия), у ставки — ставки. */
  diff: string | null;
  diff_percent: string | null;
  changed_by_name: string | null;
  changed_at: string;
}

/** Изменение плановой доплаты. Суммы — текстом NUMERIC. */
export interface IPlannedSupplementChange {
  id: number;
  /** assigned — первая доплата или после снятия; changed — замена; removed — снята. */
  action: 'assigned' | 'changed' | 'removed';
  /** null — доплата снята. */
  amount: string | null;
  date_from: string | null;
  date_to: string | null;
  prev_amount: string | null;
  prev_date_from: string | null;
  prev_date_to: string | null;
  /** Комментарий периода (миграция 364): стало и было; у старого бэкенда полей нет. */
  comment?: string | null;
  prev_comment?: string | null;
  changed_by_name: string | null;
  changed_at: string;
}

/** Журнал карточки из аудита (17.12.2026): раздел, действие, поля «было → стало». Тексты — utils/payrollAuditHistory.ts. */
export type PayrollAuditSection =
  | 'one_time' | 'deduction' | 'compensation_stop' | 'overtime_stop' | 'salary_by_days' | 'remainder_block'
  | 'housing' | 'ktu' | 'brigade_share' | 'recalc' | 'brigade_transfer' | 'terms';

export type PayrollAuditOp = 'added' | 'updated' | 'deleted' | 'restored' | 'settled' | 'closed' | 'corrected';

export type PayrollAuditFieldType = 'money' | 'date' | 'month' | 'text' | 'number' | 'bool' | 'calc_type' | 'housing_kind';

export interface IPayrollAuditField {
  key: string;
  label: string;
  type: PayrollAuditFieldType;
  before: string | null;
  after: string | null;
}

export interface IPayrollAuditChange {
  id: string;
  at: string;
  /** null — автоматически (импорт, ночная задача). */
  author: string | null;
  section: PayrollAuditSection;
  op: PayrollAuditOp;
  /** Вид удержания, адрес проживания, бригада. */
  context: string | null;
  month: string | null;
  date: string | null;
  fields: IPayrollAuditField[];
  previous_from: string | null;
  later_dates: string[];
  months: string[];
  files_added: number;
  files_removed: number;
}

/** Запись истории условий: изменение оклада / ставки или плановой доплаты, новые сверху. */
export type IPayrollTermsChange =
  | (ISalaryChange & { kind: 'salary' })
  | (IPlannedSupplementChange & { kind: 'supplement' });

/**
 * Изменение планового удержания (миграция 357) — запись «Истории изменений» карточки: назначено, изменено,
 * убрано с месяца (период закрыт), удалено. Названия — как были в момент изменения; месяцы — YYYY-MM.
 */
export interface IPlannedDeductionChange {
  id: number;
  planned_id: number;
  /** restored — «Вернуть» удалённое (миграция 419), «стало» — весь период. */
  action: 'assigned' | 'changed' | 'closed' | 'removed' | 'restored';
  kind_name: string | null;
  subkind_name: string | null;
  amount: string | null;
  month_from: string | null;
  month_to: string | null;
  /** Сумма последнего месяца (миграция 362); null — нет. */
  last_month_amount: string | null;
  prev_kind_name: string | null;
  prev_subkind_name: string | null;
  prev_amount: string | null;
  prev_month_from: string | null;
  prev_month_to: string | null;
  prev_last_month_amount: string | null;
  changed_by_name: string | null;
  /** ISO. */
  changed_at: string;
}

export type VacationStatus = 'vacation' | 'unpaid' | 'educational_leave';

export const VACATION_STATUS_LABELS: Record<VacationStatus, string> = {
  vacation: 'Ежегодный отпуск',
  unpaid: 'Без сохранения ЗП',
  educational_leave: 'Учебный отпуск',
};

/** Сводка по отпуску на сегодня (Москва). Ежегодный — без нерабочих праздничных (ст. 120 ТК). */
export interface IVacationSummary {
  year: number;
  today: string;
  used_days: number;
  planned_days: number;
  unpaid_days: number;
}

export interface IVacationPeriod {
  start_date: string;
  end_date: string;
  status: VacationStatus;
  calendar_days: number;
  holiday_days: number;
  source: 'leave_request' | 'timesheet';
  leave_request_id: number | null;
  reviewer_name: string | null;
  reviewed_at: string | null;
}

/**
 * Остаток ежегодного отпуска на сегодня: 1С на as_of (или 0 с даты приёма) + 2,33 за месяц − отгулено.
 * Дни — строкой до сотых, как NUMERIC.
 */
export interface IVacationBalance {
  source: '1c' | 'hire';
  as_of: string;
  opening_days: string;
  until: string;
  accrued_months: number;
  accrued_days: string;
  used_days: number;
  unpaid_excess_days: number;
  current_days: string;
}

export interface IEmployeeVacation {
  summary: IVacationSummary;
  history: IVacationPeriod[];
  /** null — остатка 1С нет и принят не после выгрузки: не с чего считать. */
  balance: IVacationBalance | null;
}

/** Приказ об увольнении из 1С (API, миграция 372) — действующий документ; суммы — NUMERIC строкой. */
export interface IPayrollDismissalOrder {
  guid: string;
  /** YYYY-MM. */
  month: string;
  doc_number: string;
  doc_date: string;
  dismissal_date: string | null;
  basis: string | null;
  vacation_compensation: string;
  vacation_compensation_days: string | null;
  severance: string;
  /** Дата увольнения в карточке ФОТ сейчас; null — не уволен. */
  fot_dismissal_date: string | null;
}

/** Статья «Оплачено» — столбец «Сводной ведомости» ЗУП (подписи и группы — utils/payrollPaid). */
export type PayrollPaidItemCode =
  | 'contract' | 'bonus' | 'sick_leave' | 'vacation'
  | 'housing' | 'travel' | 'overtime' | 'recalc_prev' | 'severance' | 'supplement' | 'planned_supplement' | 'loan'
  | 'kpi' | 'premium' | 'premium_contract' | 'gph' | 'extra_work' | 'substitution' | 'car_compensation' | 'deposit'
  | 'day_rate' | 'workwear_accrual' | 'advance_accrual' | 'fine_refund'
  | 'reserve' | 'material_aid' | 'imprest_overspend' | 'salary_extra' | 'vacation_compensation'
  | 'meals' | 'workwear' | 'safety_fine' | 'fines' | 'writ_deduction'
  | 'vacation_deduction' | 'loan_repayment' | 'loan_interest' | 'apartment' | 'imprest' | 'third_party'
  | 'transport' | 'mobile' | 'bank_fees' | 'alimony' | 'tmc' | 'car_rent' | 'property_damage' | 'prior_debts';

/** Сумма ячейки «Оплачено»: месяц YYYY-MM, сумма — текстом NUMERIC. */
export interface IPayrollPaidAmount {
  month: string;
  item: PayrollPaidItemCode;
  amount: string;
}

/** Условия оплаты, действовавшие в месяце расчётного листка. Сумма — текстом NUMERIC. */
export interface IPayslipTerms {
  effective_from: string;
  /** null — действуют дальше месяца. */
  effective_to: string | null;
  calc_type: PayrollCalcType;
  /** Оклад ₽/мес или ставка ₽/час; null — не задана. */
  amount: string | null;
}

/** К расчётному листку «Истории выплат»: период, дни табеля ФОТ и условия месяца. Суммы — из «Оплачено». */
export interface IPayrollPayslipInfo {
  month: string;
  /** null — сотрудник в месяце не работал (уволен раньше). */
  period_from: string | null;
  period_to: string | null;
  /** Отработано: рабочие дни графика (с плановыми выходными) и выходные сверх графика; null — нет в табеле. */
  worked_days: { workday: number; dayoff: number } | null;
  terms: IPayslipTerms[];
  /** «По ставкам ФОТ» за месяц (миграция 324); нет у старого бэкенда. В «Всего начислено» (ЗУП) не входят. */
  rate_allowances?: IPayslipRateAllowance[];
  /** «К выплате (ФОТ)»: по закрытому табелю или предварительно по живому; нет у старого бэкенда. */
  calc?: PayrollCalc;
  /** Графики месяца по дням — справочно; нет у старого бэкенда. */
  schedules?: IPayslipSchedule[];
  /** «ФСС в ЗП» месяца — строки реестров ФСС с галочкой «Отражать в ЗП» (миграция 411); нет у старого бэкенда. */
  fss_salary?: IPayslipFssLine[];
  /** Удержания 1С месяца, учтённые в «Остатке» (миграция 413); нет — null; нет у старого бэкенда. */
  deductions_1c?: string | null;
  deductions_1c_info?: IDeductions1cInfo | null;
  /** «Блокировка премии» месяца (миграция 420): месяцы YYYY-MM и причина; нет — null; нет у старого бэкенда. */
  remainder_block?: { month_from: string; month_to: string | null; comment: string } | null;
}

/** Строка «ФСС в ЗП» листка: реестр, период больничного, дни, сумма к выплате (NUMERIC строкой). */
export interface IPayslipFssLine {
  registry_number: string;
  registry_date: string;
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount: string;
}

/** График месяца в листке: имя и дни (YYYY-MM-DD, по — включительно). */
export interface IPayslipSchedule {
  name: string;
  from: string;
  to: string;
}

/** Строка расчёта ФОТ — код статьи «Оплачено» (1С), чтобы сравнивать построчно. */
export type PayrollCalcLineCode =
  | 'contract' | 'brigade' | 'bonus' | 'supplement' | 'overtime' | 'travel' | 'housing' | 'vacation' | 'sick_leave'
  | 'vacation_compensation' | 'severance';

/**
 * Чего ФОТ не посчитал: дни есть, суммы нет. brigade_output — выработка бригады не введена, brigade_no_hours —
 * введена, но делить не по чему (нет учтённых часов), brigade_error — ошибка расчёта бригады, no_days — условия есть,
 * а в табеле нет дней (итог при этом есть).
 */
export type PayrollCalcMissing =
  | 'no_norm' | 'no_terms' | 'hourly' | 'no_days' | 'vacation_pay' | 'sick_pay' | 'educational_pay'
  | 'brigade_output' | 'brigade_no_hours' | 'brigade_error';

/** Из чего сумма строки (сервер, payroll-calc.rules.ts): те же числа; деньги — NUMERIC строкой, периоды — в месяце. */
export type PayrollCalcLinePart =
  | {
    kind: 'salary';
    from: string;
    to: string;
    salary: string;
    bonus: string;
    days: number;
    norm: number;
    /** whole — полный месяц, оклад как есть; daily_kopeck — дневная ставка до копейки × дни. */
    rounding: 'whole' | 'ruble' | 'daily_kopeck';
    daily_rate?: string;
    amount: string;
  }
  /**
   * Оклад по часам (с ноября 2026): (оклад + премиальная) × минуты / норма минут графика. whole — весь месяц, оклад как
   * есть; ruble — до рубля; kopeck — до копейки один раз.
   */
  | {
    kind: 'salary_hours';
    from: string;
    to: string;
    salary: string;
    bonus: string;
    minutes: number;
    norm_minutes: number;
    rounding: 'whole' | 'ruble' | 'kopeck';
    amount: string;
  }
  /** Почасовые условия: ставка ₽/ч × минуты к оплате сегмента / 60. */
  | { kind: 'hourly'; from: string; to: string; rate: string; minutes: number; amount: string }
  | { kind: 'planned_supplement'; from: string; to: string; base: string; days: number; norm: number; amount: string }
  /** Плановая доплата при окладе по часам: × минуты периода (не больше нормы) / норма минут. */
  | {
    kind: 'planned_supplement_hours';
    from: string;
    to: string;
    base: string;
    minutes: number;
    norm_minutes: number;
    amount: string;
  }
  | { kind: 'overtime_days'; from: string; to: string; salary: string; days: number; norm: number; amount: string }
  | {
    kind: 'overtime_hours';
    from: string;
    to: string;
    salary: string;
    minutes: number;
    norm_minutes: number;
    amount: string;
  }
  | { kind: 'travel'; rate: string; days: number; norm: number; amount: string }
  /** Проживание по дням (миграция 339): ставка за день и дни; у квартиры со сменой ставки в месяце и у старого бэкенда — нет. */
  // weekend_days — у квартиры: сколько из days добавлено выходными месяца (правило 339); нет у старого бэкенда.
  | { kind: 'housing'; housing: 'apartment' | 'dormitory'; amount: string; rate?: string; days?: number; weekend_days?: number }
  /** Разовая доплата: часть на основание; старый бэкенд — одна часть без основания. */
  | { kind: 'one_time'; amount: string; reason?: string }
  /** Отпускные или больничные: статья «Оплачено» (начислено в 1С). */
  | { kind: 'paid_1c'; amount: string; replaced_one_time?: string }
  /** Отпускные или больничные: ведомость выплаты 1С (перечислено); doc_date — YYYY-MM-DD. */
  | { kind: 'payout_1c'; doc_number: string; doc_date: string; amount: string }
  /**
   * Больничный из ведомостей при «РБ» (с ноября 2026): доля ведомости за дни РБ, оплаченные табелем, — с минусом.
   * days — РБ, sick_days — Б того же больничного подряд.
   */
  | { kind: 'sick_worked'; days: number; sick_days: number; amount: string }
  | {
    kind: 'brigade';
    department_id: string;
    /** Объект, на котором делилась выработка (336); null или нет — без объекта (нет учтённых часов, старый бэкенд). */
    object_key?: string | null;
    object_name?: string | null;
    output: string | null;
    /** КТУ строкой: '1.5', '1.56' (414). */
    ktu: string;
    counted_minutes: number;
    /** Вес — КТУ в сотых × минуты (414); total_weight — сумма весов объекта (до 336 — бригады; при вписанных — невписанных). */
    weight: number;
    total_weight: number;
    amount: string | null;
    /** Доля вписана рублями (355) — эта сумма. */
    fixed_amount?: string;
    /** Σ вписанных долей объекта: остальным делится выработка минус она. */
    fixed_total?: string;
    /** Расчётный КТУ вписанной доли ('1.59'); null — сравнить не с кем. */
    effective_ktu?: string | null;
    /** Вписанные доли не сходятся с выработкой — доли нет. */
    conflict?: true;
  };

export interface IPayrollCalcLine {
  code: PayrollCalcLineCode;
  /** NUMERIC строкой; null — ФОТ сумму не считает (почасовые условия). */
  amount: string | null;
  /** Рабочих (у переработки — выходов) дней из нормы. */
  days?: { worked: number; norm: number | null };
  /** Оклад: сколько выходов добрали норму. */
  filled_dayoffs?: number;
  /**
   * Переработка: часы в будни по корректировкам (с ноября 2026 — все часы переработки, без дней); оклад и «Премиальная»
   * с ноября — часы вместо дней.
   */
  hours?: number;
  /** Доля бригады: КТУ и учтённые часы. */
  brigade?: { ktu: string; hours: number; fixed?: true };
  /** Из чего сумма; нет у старого бэкенда. */
  parts?: PayrollCalcLinePart[];
}

export interface IPayrollCalcDeduction {
  kind_id: number;
  kind: string;
  amount: string;
}

export type PayrollAbsenceStatus = 'vacation' | 'sick' | 'educational_leave' | 'unpaid';

export interface IPayrollCalcClosed {
  state: 'closed';
  /** reconstructed — графики на дату дозаполнения, а не на дату закрытия табеля. */
  quality: 'materialized' | 'reconstructed';
  basis_ids: number[];
  version_ids: number[];
  norm_days: number | null;
  period_from: string;
  period_to: string;
  worked_days: { workday: number; dayoff: number };
  absences: Record<PayrollAbsenceStatus, number>;
  lines: IPayrollCalcLine[];
  deductions: IPayrollCalcDeduction[];
  accrued: string;
  deducted: string;
  /** Начислено − удержано, без НДФЛ; null — итог неизвестен (сумму строки ФОТ не посчитал). */
  net: string | null;
  missing: PayrollCalcMissing[];
  /** «Часы по дням» месяца с окладом по часам — только в листке; нет у старого бэкенда и у месяцев по дням. */
  hours_by_day?: IPayrollCalcHoursDay[];
  /**
   * Норма графика по дням и квота Сб/Вс (миграция 368): у закрытого месяца — снимок при закрытии, у предварительного —
   * по графикам на сейчас; null — снимка нет (месяц закрыт до 368): только итог нормы.
   */
  norm_plan?: IPayrollNormPlan | null;
}

/**
 * Дата «Часов по дням»: workday — рабочий день графика (в том числе плановая Сб/Вс), dayoff — выход в выходной,
 * brigade — день оплачивает доля бригады. paid_minutes — целые часы табеля к оплате (null — часов нет); остаток
 * paid − contract − overtime − hourly не оплачивается (часы будней сверх нормы, «Без переработки»).
 */
export interface IPayrollCalcHoursDay {
  date: string;
  kind: 'workday' | 'dayoff' | 'brigade';
  paid_minutes: number | null;
  contract_minutes: number;
  overtime_minutes: number;
  hourly_minutes: number;
}

/** Снимок нормы: YYYY-MM-DD → минуты нормы дня (дни с нормой 0 не пишутся), квота Сб/Вс и минуты её дня. */
export interface IPayrollNormPlan {
  days: Record<string, number>;
  saturdays: number;
  sundays: number;
  quota_minutes: number;
}

/** Табель месяца не закрыт — посчитано по живому табелю по as_of (YYYY-MM-DD) включительно; на экране — как закрытый. */
export interface IPayrollCalcPreliminary extends Omit<IPayrollCalcClosed, 'state' | 'quality' | 'basis_ids' | 'version_ids'> {
  state: 'preliminary';
  as_of: string;
}

/** Посчитать нечем (не работал в месяце, 1-е число текущего месяца) — суммы нет. */
export interface IPayrollCalcNotClosed {
  state: 'not_closed';
  reason: 'not_covered' | 'norm_conflict' | 'no_period' | 'brigade_open';
}

/** Месяц с расчётом — закрытый или предварительно по живому табелю. */
export type PayrollCalcCounted = IPayrollCalcClosed | IPayrollCalcPreliminary;

export type PayrollCalc = PayrollCalcCounted | IPayrollCalcNotClosed;

/**
 * Поля расчёта, которые читают блок «Расчёт ФОТ» (PayslipCalcSection) и его утилиты, — без служебных quality,
 * basis_ids, version_ids. Полный расчёт подходит структурно; урезанный ответ столбца «Зарплата» табеля (миграция 382)
 * — тоже, без приведения к полному типу.
 */
type PayrollCalcViewFields = Omit<IPayrollCalcClosed, 'state' | 'quality' | 'basis_ids' | 'version_ids'>;

export type PayrollCalcCountedView = (PayrollCalcViewFields & { state: 'closed' }) | IPayrollCalcPreliminary;

export type PayrollCalcView = PayrollCalcCountedView | IPayrollCalcNotClosed;

export type PayslipRateAllowanceCode = 'travel' | 'housing' | 'dormitory_allowance';

/** Сумма по ставке «Справочника» за месяц листка — NUMERIC строкой. */
export interface IPayslipRateAllowance {
  code: PayslipRateAllowanceCode;
  amount: string;
  /**
   * Только у проезда: отработано дней (рабочие плюс плановые и согласованные выходы, не больше нормы) из нормы
   * графика за месяц; нет у старого бэкенда.
   */
  days?: { worked: number; norm: number };
  /** У проезда — ставка за полный месяц, у проживания — ставка за день; нет у старого бэкенда. */
  rate?: string;
  /** Только у проживания: за сколько дней (миграция 339); нет у старого бэкенда. */
  housing_days?: number;
}

interface IApiResponse<T> { success: boolean; data: T }

/** Условия для подписи месяца блока «Пересчёт». */
export interface IPayrollRecalcTerms {
  calc_type: PayrollCalcType;
  /** Оклад или ставка, NUMERIC строкой. */
  amount: string | null;
  bonus: string | null;
}

/** Месяц блока «Пересчёт»: итог по прежним и текущим условиям; null — посчитать нельзя. */
export interface IPayrollRecalcMonth {
  /** YYYY-MM. */
  month: string;
  was: string | null;
  became: string | null;
  /** Стало минус было; null — в итог не идёт. */
  difference: string | null;
  terms_from: IPayrollRecalcTerms | null;
  terms_to: IPayrollRecalcTerms | null;
}

/** Блок «Пересчёт» карточки (миграция 348). */
export interface IPayrollRecalc {
  /** Новые сверху; пусто — блока нет. */
  months: IPayrollRecalcMonth[];
  /** Сумма известных разниц; минус — переплата. */
  total: string;
  /** Что закрывает «Доплачено». */
  record_ids: number[];
  can_settle: boolean;
}

/** Итоги считаются сервером по всей отфильтрованной выборке, а не по странице. */
export interface IPayrollTermsListMeta {
  date: string;
  page: number;
  page_size: number;
  total: number;
  /** Сотрудники без условий в своём штате — независимо от фильтров категории и вида оплаты. */
  without_terms_total: number;
  /** Сколько в выборке уже имеют условия. 0 — фильтр по категории / виду оплаты пуст по определению. */
  with_terms_total: number;
  /** false — узел «Подрядные организации» не найден, в списке могут быть их сотрудники. */
  contractors_excluded: boolean;
  /** id узла «Подрядные организации» — его ветку убираем из дерева подразделений. */
  contractor_root_id: string | null;
  /** Курсор следующей порции; null — порция последняя. Поле может отсутствовать у старого бэкенда. */
  next_cursor?: IPayrollTermsCursor | null;
}

/**
 * Ключ сортировки и id последней строки порции — следующая начинается строго после неё.
 * key — значение ключа текстом (суммы тоже текстом, без потери точности); null — пустое.
 */
export interface IPayrollTermsCursor {
  key: string | null;
  isNull: boolean;
  id: number;
}

/** Столбцы с сортировкой (серверный whitelist). */
export type PayrollSortKey = 'name' | 'department' | 'position' | 'schedule' | 'salary' | 'bonus' | 'housing';
export type PayrollSortDir = 'asc' | 'desc';
/** Столбцы с фильтром «список значений»; у ФИО — «содержит». */
export type PayrollValueFilterColumn = Exclude<PayrollSortKey, 'name'>;

/** Фильтры столбцов; null в списке — «(пусто)». */
export interface IPayrollColumnFilters {
  values?: Partial<Record<PayrollValueFilterColumn, (string | null)[]>>;
  text?: { name?: string };
  /** Галочка «Только ГПХ» в окне фильтра «Сотрудник». */
  contract?: 'gph';
  /** Галочка «Только уволенные» там же — только в «Расчётах». */
  status?: 'fired';
  /** Галочка «Только расчёты по дням» там же — только в «Расчётах» («Справочник → Расчёты по дням»). */
  by_days?: true;
}

export interface IPayrollColumnValues {
  values: { value: string | null; count: number }[];
  /** Вариантов больше 300 — показаны первые, уточняется поиском. */
  truncated: boolean;
}

/** Параметры выборки, общие для списка и вариантов фильтра. */
export interface IPayrollTermsViewParams {
  date?: string;
  departmentId?: string;
  /** Поиск по ФИО и табельному — на сервере, по всему штату. */
  q?: string;
  /** Фильтры столбцов, сериализованные serializePayrollColumnFilters ('' — без фильтров). */
  cf?: string;
  /** Только этот сотрудник (карточка открыта → «Расчёты»); старый бэкенд параметр не знает. */
  employeeId?: number;
  /** «Расчёты»: группа — ИТР (ЛИНИЯ, остальные СУ-10, ИТР СМ), Рабочие (бригады, рабочие СМ); СМ — по должности. */
  group?: PayrollDepartmentGroup;
  /** «Расчёты» за месяцы: объект месяца, как в «Своде» — id объекта СКУД, 'office' или 'unknown'; без месяцев — 400. */
  objectKey?: string;
}

const appendViewParams = (search: URLSearchParams, params: IPayrollTermsViewParams): void => {
  if (params.date) search.set('date', params.date);
  if (params.departmentId) search.set('department_id', params.departmentId);
  if (params.q) search.set('q', params.q);
  if (params.cf) search.set('cf', params.cf);
  if (params.employeeId) search.set('employee_id', String(params.employeeId));
  if (params.group) search.set('group', params.group);
  if (params.objectKey) search.set('object', params.objectKey);
};

/** Вариант поля «Все объекты» «Расчётов»: count — уникальные сотрудники. */
export interface IPayrollMonthObject {
  key: string;
  name: string;
  count: number;
}

/** Вид удержания — ответ на добавление и переименование в «Справочнике» (список — с подвидами, IStaffDeductionKind). */
export interface IPayrollDeductionKind {
  id: number;
  name: string;
}

/** Значение ставки с месяца effective_from (YYYY-MM) до следующей записи; null — ставку отключили. */
export interface IPayrollRateValue {
  effective_from: string;
  amount: string | null;
}

/** Ставка из справочника («Расчёты» → «Справочник»). Значение — текстом NUMERIC; не задано — null. */
export interface IPayrollRate {
  id: number;
  name: string;
  /** Значение на текущий месяц МСК. */
  amount: string | number | null;
  /** Ставка, привязанная к функционалу (миграция 313): название не меняется, удалить нельзя. */
  code: string | null;
  /** История значений по возрастанию месяца (миграция 324); нет у старого бэкенда. */
  values?: IPayrollRateValue[];
}

/**
 * Код ставки «Доплата за проживание» (миграция 315): значение — сумма по умолчанию при добавлении сотрудника
 * в список «Квартира» («Справочник» → «Доплата»).
 */
export const HOUSING_RATE_CODE = 'housing';

/** Код ставки «Доплата за общежитие» (миграция 317): её значение за месяц — сумма всем из таблицы «Общежитие». */
export const DORMITORY_ALLOWANCE_RATE_CODE = 'dormitory_allowance';

/** Учётка из списка доступа к разделу «Зарплата» (миграция 310) — окно «Справочник», только чтение. */
export interface IPayrollSectionUser {
  user_id: string;
  full_name: string | null;
}

/** Название и значение ставки при правке; значение — с месяца effective_month (не передан — с текущего). */
export interface IPayrollRatePayload {
  name: string;
  amount: number | null;
  effective_month?: string;
}

export interface IPayrollTermsListResult {
  rows: IPayrollTermsRow[];
  meta: IPayrollTermsListMeta;
}

/** Порция подгрузки при прокрутке — максимум, который принимает сервер. */
export const PAYROLL_TERMS_PAGE_SIZE = 500;

/** Очередь столбцов ФОТ «Расчётов»: одна порция за раз (payrollService.calcColumns). */
const calcColumnsQueue = createSerialRunner();

/** Месяцы сумм «Расчётов» (YYYY-MM); пусто или 'all' — весь период, как у «Свода». */
export type PayrollPaidMonths = string[] | 'all';

/** Варианты фильтра столбца: на «Расчётах» — по тем же людям, что в строках за эти месяцы. */
export interface IPayrollColumnValuesParams extends IPayrollTermsViewParams {
  paidMonths?: PayrollPaidMonths;
}

export const payrollService = {
  listTerms: async (params: IPayrollTermsViewParams & {
    sort: PayrollSortKey;
    dir: PayrollSortDir;
    pageSize?: number;
    /** Курсор порции; без него — первая порция. */
    cursor?: IPayrollTermsCursor | null;
    /** «Расчёты»: суммы «Оплачено» за эти месяцы вместо «Выплачено». */
    paidMonths?: PayrollPaidMonths;
    /** «Расчёты»: строки сразу, без столбцов ФОТ — их отдаёт calcColumns. Старый бэкенд параметр не знает и считает сам. */
    deferCalc?: boolean;
  }, signal?: AbortSignal): Promise<IPayrollTermsListResult> => {
    const search = new URLSearchParams();
    appendViewParams(search, params);
    search.set('sort', params.sort);
    search.set('dir', params.dir);
    search.set('page_size', String(params.pageSize ?? PAYROLL_TERMS_PAGE_SIZE));
    if (params.paidMonths) {
      const { paidMonths } = params;
      search.set('paid_months', paidMonths === 'all' || paidMonths.length === 0 ? 'all' : paidMonths.join(','));
    }
    if (params.deferCalc) search.set('defer_calc', '1');
    if (params.cursor) {
      search.set('after_null', params.cursor.isNull ? '1' : '0');
      if (!params.cursor.isNull && params.cursor.key !== null) search.set('after_key', params.cursor.key);
      search.set('after_id', String(params.cursor.id));
    }
    const res = await apiClient.get<IApiResponse<IPayrollTermsRow[]> & { meta: IPayrollTermsListMeta }>(
      `/payroll/terms?${search.toString()}`,
      { signal },
    );
    return { rows: res.data, meta: res.meta };
  },

  /**
   * Столбцы ФОТ «Расчётов» для порции списка: только сотрудники в охвате, в порядке id. available: false — ФОТ за
   * эти месяцы не считается («весь период», больше 12 месяцев).
   */
  calcColumns: async (
    employeeIds: readonly number[],
    months: PayrollPaidMonths,
    signal?: AbortSignal,
  ): Promise<IPayrollCalcColumnsResult> => {
    const search = new URLSearchParams();
    search.set('employee_ids', employeeIds.join(','));
    search.set('paid_months', months === 'all' || months.length === 0 ? 'all' : months.join(','));
    // Незакрытый табель — предварительно по живому табелю, с пометкой (без параметра сервер считает только закрытый).
    search.set('preliminary', '1');
    // По одной порции на вкладку при любом запуске (экран, invalidate, «Повторить», экспорт): параллельные расчёты на
    // сервере идут в разы дольше.
    return calcColumnsQueue(async () => (await apiClient.get<IApiResponse<IPayrollCalcColumnsResult>>(
      `/payroll/terms/calc-columns?${search.toString()}`,
      { signal },
    )).data, signal);
  },

  /**
   * «Выплачено» «Условий оплаты» для порции списка за 6 закрытых месяцев перед месяцем date: месяц из 1С, иначе
   * расчёт ФОТ, как «Свод». Только сотрудники в охвате; месяцы без суммы в payouts не входят.
   */
  termsPayouts: async (
    employeeIds: readonly number[],
    date: string,
    signal?: AbortSignal,
  ): Promise<IPayrollTermsPayoutsResult> => {
    const search = new URLSearchParams({ employee_ids: employeeIds.join(','), date });
    return (await apiClient.get<IApiResponse<IPayrollTermsPayoutsResult>>(
      `/payroll/terms/payouts?${search.toString()}`,
      { signal },
    )).data;
  },

  /**
   * Варианты поля «Все объекты» «Расчётов»: объекты месяцев, как в «Своде», у сотрудников выбранных отдела или группы.
   * Поиск, фильтры столбцов и выбранный объект сервер не применяет — их и не передаём.
   */
  monthObjects: async (
    params: { months: string[]; date: string; departmentId?: string; group?: PayrollDepartmentGroup },
    signal?: AbortSignal,
  ): Promise<IPayrollMonthObject[]> => {
    const search = new URLSearchParams();
    search.set('paid_months', params.months.join(','));
    search.set('date', params.date);
    if (params.departmentId) search.set('department_id', params.departmentId);
    if (params.group) search.set('group', params.group);
    return (await apiClient.get<IApiResponse<IPayrollMonthObject[]>>(
      `/payroll/terms/month-objects?${search.toString()}`,
      { signal },
    )).data;
  },

  /** Варианты фильтра столбца с количеством — без фильтра самого столбца. */
  getColumnValues: async (
    column: PayrollValueFilterColumn,
    valueSearch: string,
    params: IPayrollColumnValuesParams,
    signal?: AbortSignal,
  ): Promise<IPayrollColumnValues> => {
    const search = new URLSearchParams();
    appendViewParams(search, params);
    search.set('column', column);
    if (valueSearch) search.set('value_q', valueSearch);
    if (params.paidMonths) {
      const { paidMonths } = params;
      search.set('paid_months', paidMonths === 'all' || paidMonths.length === 0 ? 'all' : paidMonths.join(','));
    }
    const res = await apiClient.get<IApiResponse<IPayrollColumnValues>>(
      `/payroll/terms/column-values?${search.toString()}`,
      { signal },
    );
    return res.data;
  },

  getHistory: async (employeeId: number): Promise<IPayrollTermsHistoryRow[]> => {
    const res = await apiClient.get<IApiResponse<IPayrollTermsHistoryRow[]>>(
      `/payroll/terms/employee/${employeeId}`,
    );
    return res.data;
  },

  /**
   * Действующие плановые доплаты сотрудника (миграция 369 — их может быть несколько): последняя по дате — первой.
   * Список окна сотрудника и «Подробно», лист «Условия» экспорта карточки.
   */
  getEmployeePlannedSupplements: async (employeeId: number, signal?: AbortSignal): Promise<IEmployeePlannedSupplement[]> => {
    const res = await apiClient.get<IApiResponse<IEmployeePlannedSupplement[]>>(
      `/payroll/terms/employee/${employeeId}/planned-supplements`,
      { signal },
    );
    return res.data;
  },

  /** История условий: оклад / ставка и плановая доплата одним журналом, новые сверху. */
  getTermsChanges: async (employeeId: number, signal?: AbortSignal): Promise<IPayrollTermsChange[]> => {
    const res = await apiClient.get<IApiResponse<IPayrollTermsChange[]>>(
      `/payroll/terms/employee/${employeeId}/changes`,
      { signal },
    );
    return res.data;
  },

  /** Изменения сотрудника, видные только в аудите: разовые доплаты, удержания, периоды, проживание, КТУ, исправления условий. */
  getEmployeeAuditChanges: async (employeeId: number, signal?: AbortSignal): Promise<IPayrollAuditChange[]> => {
    const res = await apiClient.get<IApiResponse<IPayrollAuditChange[]>>(
      `/payroll/terms/employee/${employeeId}/audit-changes`,
      { signal },
    );
    return res.data;
  },

  /** Сколько дней отпуска использовано в текущем году, остаток и история отпусков по табелю. */
  getVacation: async (employeeId: number, signal?: AbortSignal): Promise<IEmployeeVacation> => {
    const res = await apiClient.get<IApiResponse<IEmployeeVacation>>(
      `/payroll/vacation/employee/${employeeId}`,
      { signal },
    );
    return res.data;
  },

  /** «Оплачено» за месяцы from — to и приказы об увольнении из 1С за те же месяцы («Подробно»). */
  getPaidWithOrders: async (
    employeeId: number, from: string, to: string, signal?: AbortSignal,
  ): Promise<{ amounts: IPayrollPaidAmount[]; dismissalOrders: IPayrollDismissalOrder[] }> => {
    const search = new URLSearchParams({ from, to });
    const res = await apiClient.get<IApiResponse<IPayrollPaidAmount[]> & { dismissal_orders?: IPayrollDismissalOrder[] }>(
      `/payroll/terms/employee/${employeeId}/paid?${search.toString()}`,
      { signal },
    );
    return { amounts: res.data, dismissalOrders: res.dismissal_orders ?? [] };
  },

  /** «Оплачено» за месяцы from — to (YYYY-MM, включительно). */
  getPaid: async (employeeId: number, from: string, to: string, signal?: AbortSignal): Promise<IPayrollPaidAmount[]> => {
    const search = new URLSearchParams({ from, to });
    const res = await apiClient.get<IApiResponse<IPayrollPaidAmount[]>>(
      `/payroll/terms/employee/${employeeId}/paid?${search.toString()}`,
      { signal },
    );
    return res.data;
  },

  /** Расчётный листок месяца YYYY-MM: период, дни табеля и условия оплаты. */
  getPayslip: async (employeeId: number, month: string, signal?: AbortSignal): Promise<IPayrollPayslipInfo> => {
    // preliminary=1 — незакрытый табель тоже считается (по живому); старый бэкенд параметр отбрасывает.
    const search = new URLSearchParams({ month, preliminary: '1' });
    const res = await apiClient.get<IApiResponse<IPayrollPayslipInfo>>(
      `/payroll/terms/employee/${employeeId}/payslip?${search.toString()}`,
      { signal },
    );
    return res.data;
  },

  /** xlsx карточки сотрудника: условия и история выплат — два листа из снимка карточки. */
  exportCard: (snapshot: IPayrollCardExport): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/payroll/terms/card/export', snapshot.file_name, {
      method: 'POST',
      body: JSON.stringify(snapshot),
      timeoutMs: 120_000,
    }),

  /** Справочник видов удержаний с подвидами — в порядке списка; то же дерево, что у кадров. */
  listDeductionKinds: async (signal?: AbortSignal): Promise<IStaffDeductionKind[]> => {
    const res = await apiClient.get<IApiResponse<IStaffDeductionKind[]>>('/payroll/deduction-kinds', { signal });
    return res.data;
  },

  /** Удержания сотрудника (вид, подвид, месяц, сумма) — в его окне на «Расчётах» только чтение. */
  getEmployeeStaffDeductions: async (employeeId: number, signal?: AbortSignal): Promise<IStaffDeduction[]> => {
    const res = await apiClient.get<IApiResponse<IStaffDeduction[]>>(
      `/payroll/deductions/employee/${employeeId}/staff`,
      { signal },
    );
    return res.data;
  },

  /** Плановые удержания сотрудника (миграция 357), новые сверху — окно сотрудника, только чтение. */
  getEmployeePlannedDeductions: async (employeeId: number, signal?: AbortSignal): Promise<IPlannedDeduction[]> => {
    const res = await apiClient.get<IApiResponse<IPlannedDeduction[]>>(
      `/payroll/deductions/employee/${employeeId}/planned`,
      { signal },
    );
    return res.data;
  },

  /** История плановых удержаний сотрудника для «Истории изменений» карточки, новые сверху. */
  getEmployeePlannedDeductionChanges: async (employeeId: number, signal?: AbortSignal): Promise<IPlannedDeductionChange[]> => {
    const res = await apiClient.get<IApiResponse<IPlannedDeductionChange[]>>(
      `/payroll/deductions/employee/${employeeId}/planned/changes`,
      { signal },
    );
    return res.data;
  },

  /** Добавить вид удержания; такой уже есть — ApiError 409. */
  addDeductionKind: async (name: string): Promise<IPayrollDeductionKind> => {
    const res = await apiClient.post<IApiResponse<IPayrollDeductionKind>>('/payroll/deduction-kinds', { name });
    return res.data;
  },

  /** Переименовать вид удержания; название занято — ApiError 409. */
  renameDeductionKind: async (kindId: number, name: string): Promise<IPayrollDeductionKind> => {
    const res = await apiClient.patch<IApiResponse<IPayrollDeductionKind>>(`/payroll/deduction-kinds/${kindId}`, { name });
    return res.data;
  },

  /** Удалить вид удержания; назначен сотрудникам — ApiError 409. */
  deleteDeductionKind: async (kindId: number): Promise<void> => {
    await apiClient.delete<IApiResponse<IPayrollDeductionKind>>(`/payroll/deduction-kinds/${kindId}`);
  },

  /** Подвиды видов — тот же справочник, что у кадров, через API «Зарплаты». */
  deductionSubkinds: {
    add: async (kindId, payload) => {
      const res = await apiClient.post<IApiResponse<IDeductionSubkind>>(`/payroll/deduction-kinds/${kindId}/subkinds`, payload);
      return res.data;
    },
    update: async (subkindId, payload) => {
      const res = await apiClient.patch<IApiResponse<IDeductionSubkind>>(`/payroll/deduction-subkinds/${subkindId}`, payload);
      return res.data;
    },
    remove: async subkindId => {
      await apiClient.delete<IApiResponse<IDeductionSubkind>>(`/payroll/deduction-subkinds/${subkindId}`);
    },
  } satisfies IDeductionSubkindsApi,

  /** Справочник ставок — в порядке добавления. */
  listRates: async (signal?: AbortSignal): Promise<IPayrollRate[]> => {
    const res = await apiClient.get<IApiResponse<IPayrollRate[]>>('/payroll/rates', { signal });
    return res.data;
  },

  /** Изменить название и значение ставки; название занято или у ставки с кодом сменили название — ApiError 409. */
  updateRate: async (rateId: number, payload: IPayrollRatePayload): Promise<IPayrollRate> => {
    const res = await apiClient.patch<IApiResponse<IPayrollRate>>(`/payroll/rates/${rateId}`, payload);
    return res.data;
  },

  deleteRate: async (rateId: number): Promise<void> => {
    await apiClient.delete<IApiResponse<IPayrollRate>>(`/payroll/rates/${rateId}`);
  },

  /** Кому доступен раздел «Зарплата» — по алфавиту. Список ведётся в БД. */
  listSectionAccess: async (signal?: AbortSignal): Promise<IPayrollSectionUser[]> => {
    const res = await apiClient.get<IApiResponse<IPayrollSectionUser[]>>('/payroll/section-access', { signal });
    return res.data;
  },

  getRecalc: async (employeeId: number, signal?: AbortSignal): Promise<IPayrollRecalc> => {
    const res = await apiClient.get<IApiResponse<IPayrollRecalc>>(`/payroll/terms/employee/${employeeId}/recalc`, { signal });
    return res.data;
  },

  settleRecalc: async (employeeId: number, recordIds: readonly number[]): Promise<void> => {
    await apiClient.post<IApiResponse<{ settled: number }>>(
      `/payroll/terms/employee/${employeeId}/recalc/settle`,
      { record_ids: recordIds },
    );
  },

  assign: async (employeeId: number, payload: IAssignTermsPayload): Promise<{ terms_id: number }> => {
    const res = await apiClient.post<IApiResponse<{ terms_id: number }>>(
      `/payroll/terms/employee/${employeeId}`,
      payload,
    );
    return res.data;
  },
};
