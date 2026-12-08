import { apiClient } from '../api/client';

/** Бланк заявки на приём на работу (миграция 399): приказ №2, 14 пунктов. */
export type OnboardingStatus = 'awaiting_manager' | 'submitted' | 'returned' | 'approved' | 'completed' | 'cancelled';
export type OnboardingContractType = 'labor' | 'gph' | 'fixed_term';
export type OnboardingScheduleType = '5_2_holidays' | '5_2_2sat' | '5_2_2sat_holidays' | '5_2_1sat_holidays' | '6_1' | '7_0';
export type OnboardingWorkPlaceType = 'office' | 'object';
export type OnboardingProbationType = '3m' | 'other';
export type OnboardingScope = 'full' | 'it' | 'participant';

export interface IOnboardingCaps {
  can_edit: boolean;
  can_submit: boolean;
  can_decide: boolean;
  can_set_responsible: boolean;
  can_complete: boolean;
  can_cancel: boolean;
  can_change_manager: boolean;
  can_see_salary: boolean;
}

export interface IOnboardingForm {
  id: number;
  request_id: number | null;
  candidate_id: number | null;
  status: OnboardingStatus;
  manager_user_id: string | null;
  manager_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  responsible_user_id: string | null;
  responsible_name: string | null;
  completed_by_name: string | null;
  cancelled_by_name: string | null;
  /** YYYY-MM-DD */
  start_date: string;
  contract_type: OnboardingContractType | null;
  department_id: string | null;
  department_name: string | null;
  employee_full_name: string;
  position_title: string | null;
  reports_to: string | null;
  schedule_type: OnboardingScheduleType | null;
  /** HH:MM */
  work_time_from: string | null;
  work_time_to: string | null;
  lunch_text: string | null;
  work_place_type: OnboardingWorkPlaceType | null;
  work_place_text: string | null;
  probation_type: OnboardingProbationType | null;
  probation_text: string | null;
  /** Деньги — строкой NUMERIC ("150000.50"), без перевода в число. */
  salary_probation: string | null;
  salary_main: string | null;
  salary_base_part: string | null;
  salary_bonus_part: string | null;
  extra_travel: boolean;
  extra_mobile: boolean;
  extra_workwear: boolean;
  extra_other: string | null;
  return_comment: string | null;
  cancel_reason: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  /** Метка правки: возвращается серверу как есть — им сверяется «бланк не изменён в другом окне». */
  version: string;
  /** Без права на зарплату сервер вырезает п. 11–12 (и комментарий возврата). */
  salary_hidden: boolean;
  caps: IOnboardingCaps;
}

export interface IOnboardingEvent {
  id: number;
  kind: string;
  body: string | null;
  author_name: string | null;
  created_at: string;
}

export interface IOnboardingFormDetail extends IOnboardingForm {
  events: IOnboardingEvent[];
}

export interface IOnboardingListMeta {
  scope: OnboardingScope;
  can_decide: boolean;
  user_id: string;
}

export interface IOnboardingPerson {
  user_id: string;
  full_name: string | null;
  position: string | null;
}

export type OnboardingManagerReason = 'approved_by' | 'department' | 'author' | 'search';

export interface IOnboardingManagerOption extends IOnboardingPerson {
  reason: OnboardingManagerReason;
}

export interface IOnboardingCandidateContext {
  candidate_id: number;
  request_id: number;
  full_name: string;
  status: string;
  position_title: string | null;
  department_id: string | null;
  department_name: string | null;
  approved_by: string | null;
  author_user_id: string | null;
}

export interface IOnboardingManagerOptions {
  candidate: IOnboardingCandidateContext | null;
  options: IOnboardingManagerOption[];
}

/** Ответ любого действия: свежая карточка или null, если право смотреть её пропало. */
export interface IOnboardingActionResult {
  id: number;
  changed: boolean;
  form: IOnboardingFormDetail | null;
}

/** Поля, которые правит руководитель (PATCH /:id). Только изменённые — остальные сервер не трогает. */
export type OnboardingDraftPatch = Partial<Pick<IOnboardingForm,
  | 'contract_type' | 'department_name' | 'employee_full_name' | 'position_title' | 'reports_to' | 'start_date'
  | 'schedule_type' | 'work_time_from' | 'work_time_to' | 'lunch_text' | 'work_place_type' | 'work_place_text'
  | 'probation_type' | 'probation_text' | 'salary_probation' | 'salary_main' | 'salary_base_part' | 'salary_bonus_part'
  | 'extra_travel' | 'extra_mobile' | 'extra_workwear' | 'extra_other'
>>;

export type OnboardingDraftField = keyof OnboardingDraftPatch;

interface IApiResponse<T> {
  success?: boolean;
  data: T;
}

interface IListResponse extends IApiResponse<IOnboardingForm[]> {
  meta: IOnboardingListMeta;
}

const BASE = '/hiring-onboarding';

export const hiringOnboardingService = {
  async list(): Promise<{ data: IOnboardingForm[]; meta: IOnboardingListMeta }> {
    const res = await apiClient.get<IListResponse>(BASE);
    return { data: res.data ?? [], meta: res.meta };
  },

  async getById(id: number): Promise<IOnboardingFormDetail> {
    const res = await apiClient.get<IApiResponse<IOnboardingFormDetail>>(`${BASE}/${id}`);
    return res.data;
  },

  /** Без q — подсказки (утвердивший, руководитель отдела, автор заявки); q от 2 символов — поиск по ФИО. */
  async managerOptions(source: { candidateId: number } | { formId: number }, q = ''): Promise<IOnboardingManagerOptions> {
    const params = new URLSearchParams();
    if ('candidateId' in source) params.set('candidate_id', String(source.candidateId));
    else params.set('form_id', String(source.formId));
    if (q) params.set('q', q);
    const res = await apiClient.get<IApiResponse<IOnboardingManagerOptions>>(`${BASE}/manager-options?${params.toString()}`);
    return res.data;
  },

  async responsibleOptions(): Promise<IOnboardingPerson[]> {
    const res = await apiClient.get<IApiResponse<IOnboardingPerson[]>>(`${BASE}/responsible-options`);
    return res.data ?? [];
  },

  /** «Принял оффер»: кандидат → «Принят» и бланк руководителю. 409 + form_id — у кандидата уже есть другой бланк. */
  async create(body: { candidate_id: number; start_date: string; manager_user_id: string }): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(BASE, body);
    return res.data;
  },

  /** 409 code=stale — бланк изменён в другом окне. */
  async saveDraft(id: number, version: string, patch: OnboardingDraftPatch): Promise<IOnboardingActionResult> {
    const res = await apiClient.patch<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}`, { version, ...patch });
    return res.data;
  },

  /** 400 + missing — список незаполненных пунктов. */
  async submit(id: number, version: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/submit`, { version });
    return res.data;
  },

  async returnForm(id: number, comment: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/return`, { comment });
    return res.data;
  },

  async approve(id: number, responsibleUserId: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/approve`, { responsible_user_id: responsibleUserId });
    return res.data;
  },

  async setResponsible(id: number, responsibleUserId: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.patch<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/responsible`, { responsible_user_id: responsibleUserId });
    return res.data;
  },

  async complete(id: number): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/complete`, {});
    return res.data;
  },

  async cancel(id: number, reason: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.post<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/cancel`, reason ? { reason } : {});
    return res.data;
  },

  async changeManager(id: number, managerUserId: string): Promise<IOnboardingActionResult> {
    const res = await apiClient.patch<IApiResponse<IOnboardingActionResult>>(`${BASE}/${id}/manager`, { manager_user_id: managerUserId });
    return res.data;
  },

  /** Word с бланком; имя — из Content-Disposition filename*. */
  downloadDocx(id: number): Promise<{ blob: Blob; filename: string }> {
    return apiClient.download(`${BASE}/${id}/docx`, `Бланк приёма ${id}.docx`);
  },
};

// ─── Подписи (как в бланке приказа №2) ───────────────────────────────────────────────────────────────────────────

export const ONBOARDING_STATUS_LABELS: Record<OnboardingStatus, string> = {
  awaiting_manager: 'Ждёт руководителя',
  submitted: 'На согласовании',
  returned: 'На доработке',
  approved: 'Согласован',
  completed: 'Оформлен',
  cancelled: 'Отменён',
};

export const ONBOARDING_ACTIVE_STATUSES: readonly OnboardingStatus[] = ['awaiting_manager', 'submitted', 'returned', 'approved'];

export const CONTRACT_TYPE_OPTIONS: ReadonlyArray<{ value: OnboardingContractType; label: string }> = [
  { value: 'labor', label: 'Трудовой' },
  { value: 'gph', label: 'ГПХ' },
  { value: 'fixed_term', label: 'Срочный' },
];

export const SCHEDULE_TYPE_OPTIONS: ReadonlyArray<{ value: OnboardingScheduleType; label: string }> = [
  { value: '5_2_holidays', label: '5/2 + праздники РФ' },
  { value: '5_2_2sat', label: '5/2 + 2 субботы' },
  { value: '5_2_2sat_holidays', label: '5/2 + 2 субботы + праздники РФ' },
  { value: '5_2_1sat_holidays', label: '5/2 + 1 суббота + праздники РФ' },
  { value: '6_1', label: '6/1' },
  { value: '7_0', label: '7/0' },
];

export const WORK_PLACE_OPTIONS: ReadonlyArray<{ value: OnboardingWorkPlaceType; label: string }> = [
  { value: 'office', label: 'Офис' },
  { value: 'object', label: 'Объект' },
];

export const PROBATION_OPTIONS: ReadonlyArray<{ value: OnboardingProbationType; label: string }> = [
  { value: '3m', label: '3 месяца' },
  { value: 'other', label: 'Иное' },
];

export const PAYMENT_DATES_TEXT = '18-го числа аванс, 3-го числа зарплата, после 18–30-го числа премия';

export const EXTRA_TRAVEL_LABEL = 'Компенсация проезда в городском транспорте — 2730 руб/мес';
export const EXTRA_MOBILE_LABEL = 'Безлимитная корпоративная мобильная связь';
export const EXTRA_WORKWEAR_LABEL = 'Спецодежда';

export const MANAGER_REASON_LABELS: Record<OnboardingManagerReason, string> = {
  approved_by: 'утвердил кандидата',
  department: 'руководитель отдела',
  author: 'автор заявки',
  search: '',
};

export const ONBOARDING_EVENT_LABELS: Record<string, string> = {
  created: 'Бланк отправлен руководителю',
  date_changed: 'Изменена дата выхода',
  submitted: 'Отправлен на согласование',
  returned: 'Возвращён на доработку',
  approved: 'Согласован',
  responsible_changed: 'Сменён ответственный',
  completed: 'Оформлен',
  cancelled: 'Отменён',
  manager_changed: 'Сменён руководитель',
};
