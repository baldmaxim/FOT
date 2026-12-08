/**
 * Бланк заявки на приём на работу (миграция 399) — /api/hiring-onboarding.
 *
 * Флаг выключен — 404 на всё (гард маршрута). Видимость бланка — hiring-onboarding-access.service, права действий —
 * resolveOnboardingCaps; зарплату (п. 11–12) без права вырезает сервер — и в карточке, и в Word.
 */
import type { Response } from 'express';
import { z } from 'zod';

import {
  getRequestOnboardingScope,
  isHiringOnboardingEnabled,
  isHrHeadEmployee,
} from '../services/hiring-onboarding-access.service.js';
import {
  approveOnboardingForm,
  cancelOnboardingForm,
  changeOnboardingManager,
  completeOnboardingForm,
  createOnboardingFromCandidate,
  OnboardingError,
  returnOnboardingForm,
  saveOnboardingDraft,
  setOnboardingResponsible,
  submitOnboardingForm,
  type IOnboardingActionResult,
  type OnboardingDraftPatch,
} from '../services/hiring-onboarding-actions.service.js';
import { buildOnboardingDocx, buildOnboardingDocxFileName } from '../services/hiring-onboarding-docx.service.js';
import { dispatchOnboardingNotifications } from '../services/hiring-onboarding-notify.service.js';
import {
  loadCandidateContext,
  searchOnboardingPeople,
  suggestOnboardingManagers,
} from '../services/hiring-onboarding-people.service.js';
import {
  canViewForm,
  isCoordinator,
  isDecider,
  listOnboardingEvents,
  listOnboardingForms,
  listOnboardingResponsibleOptions,
  loadOnboardingForm,
  redactOnboardingEvents,
  redactOnboardingForm,
  resolveOnboardingCaps,
  type IOnboardingActor,
} from '../services/hiring-onboarding.service.js';
import { canManageHiring, canWorkHiringRequest } from '../services/hiring-manage-rights.service.js';
import { getIo } from '../socket/io-instance.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { addDays } from '../services/timesheet-range.service.js';

// ─── Проверка ввода ─────────────────────────────────────────────────────────────────────────────────────────────────

const isCalendarDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

/** Дата выхода: не раньше месяца назад (оформляют задним числом) и не дальше года вперёд. */
const startDateSchema = z.string().refine(isCalendarDate, 'Некорректная дата выхода').refine((value) => {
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

const draftSchema = z.object({
  version: z.string().min(1),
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

const createSchema = z.object({
  candidate_id: z.coerce.number().int().positive(),
  start_date: startDateSchema,
  manager_user_id: z.string().uuid('Выберите руководителя'),
});

const userIdSchema = (message: string) => z.string().uuid(message);

// ─── Общее ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const parseId = (raw: unknown): number | null => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const firstIssue = (error: z.ZodError): string => error.issues[0]?.message ?? 'Некорректные данные';

const fail = (res: Response, err: unknown, fallback: string): void => {
  if (err instanceof OnboardingError) {
    res.status(err.status).json({ success: false, error: err.message, ...err.data });
    return;
  }
  console.error(`[hiring-onboarding] ${fallback}:`, err);
  res.status(500).json({ success: false, error: fallback });
};

const buildActor = async (req: AuthenticatedRequest): Promise<IOnboardingActor> => {
  const [scope, isHrHead, manage] = await Promise.all([
    getRequestOnboardingScope(req),
    isHrHeadEmployee(req.user.employee_id),
    canManageHiring(req),
  ]);
  return {
    userId: req.user.id,
    employeeId: req.user.employee_id ?? null,
    isAdmin: !!req.user.is_admin,
    scope,
    isHrHead,
    canManageHiring: manage,
  };
};

/** Новый участник бланка (руководитель, кадровик) получает вкладку без перезахода. */
const emitAccessChanged = (userIds: Array<string | null | undefined>): void => {
  const io = getIo();
  if (!io) return;
  for (const userId of new Set(userIds.filter((id): id is string => !!id))) {
    io.to(`user:${userId}`).emit('profile:access_changed');
  }
};

const formView = async (actor: IOnboardingActor, formId: number) => {
  const form = await loadOnboardingForm(formId);
  if (!form || !canViewForm(actor, form)) return null;
  const caps = resolveOnboardingCaps(actor, form);
  const events = await listOnboardingEvents(formId);
  return {
    ...redactOnboardingForm(form, caps.can_see_salary),
    caps,
    events: redactOnboardingEvents(events, caps.can_see_salary),
  };
};

/** После коммита: уведомления, обновление доступа, свежая карточка (её право смотреть — заново). */
const finish = async (
  req: AuthenticatedRequest,
  res: Response,
  result: IOnboardingActionResult,
  accessChangedFor: Array<string | null | undefined> = [],
  status = 200,
): Promise<void> => {
  await dispatchOnboardingNotifications(result.notifications);
  if (result.changed) emitAccessChanged(accessChangedFor);
  // Охват мог измениться (стал участником) — считаем заново.
  req.user.__onboarding_scope = undefined;
  const view = await formView(await buildActor(req), result.formId);
  res.status(status).json({ success: true, data: { id: result.formId, changed: result.changed, form: view } });
};

// ─── Обработчики ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Гард маршрута: флаг выключен — раздела нет. */
const requireEnabled = async (_req: AuthenticatedRequest, res: Response, next: () => void): Promise<void> => {
  if (await isHiringOnboardingEnabled()) {
    next();
    return;
  }
  res.status(404).json({ success: false, error: 'Раздел не найден' });
};

const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const actor = await buildActor(req);
    if (!actor.scope) {
      res.status(403).json({ success: false, error: 'Нет доступа к бланкам приёма' });
      return;
    }
    const forms = await listOnboardingForms(actor.scope, actor.userId);
    const data = forms.map(form => {
      const caps = resolveOnboardingCaps(actor, form);
      return { ...redactOnboardingForm(form, caps.can_see_salary), caps };
    });
    res.json({ success: true, data, meta: { scope: actor.scope, can_decide: isDecider(actor), user_id: actor.userId } });
  } catch (err) {
    fail(res, err, 'Ошибка загрузки бланков приёма');
  }
};

const getById = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const formId = parseId(req.params.id);
  if (!formId) {
    res.status(400).json({ success: false, error: 'Некорректный бланк' });
    return;
  }
  try {
    const view = await formView(await buildActor(req), formId);
    if (!view) {
      res.status(404).json({ success: false, error: 'Бланк не найден' });
      return;
    }
    res.json({ success: true, data: view });
  } catch (err) {
    fail(res, err, 'Ошибка загрузки бланка');
  }
};

/** GET /manager-options?candidate_id=… | ?form_id=… [&q=…] — кого поставить руководителем. */
const managerOptions = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const candidateId = parseId(req.query.candidate_id);
    const formId = parseId(req.query.form_id);
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    if (candidateId) {
      const context = await loadCandidateContext(candidateId);
      if (!context) {
        res.status(404).json({ success: false, error: 'Кандидат не найден' });
        return;
      }
      if (!(await canWorkHiringRequest(req, context.request_id))) {
        res.status(403).json({ success: false, error: 'Нет прав на кандидата' });
        return;
      }
      const options = q ? await searchOnboardingPeople(q) : await suggestOnboardingManagers(context);
      res.json({ success: true, data: { candidate: context, options } });
      return;
    }
    if (formId) {
      const actor = await buildActor(req);
      const form = await loadOnboardingForm(formId);
      if (!form || !canViewForm(actor, form)) {
        res.status(404).json({ success: false, error: 'Бланк не найден' });
        return;
      }
      if (!isCoordinator(actor, form)) {
        res.status(403).json({ success: false, error: 'Нет прав менять руководителя' });
        return;
      }
      const context = form.candidate_id ? await loadCandidateContext(form.candidate_id) : null;
      const options = q || !context ? await searchOnboardingPeople(q) : await suggestOnboardingManagers(context);
      res.json({ success: true, data: { candidate: context, options } });
      return;
    }
    res.status(400).json({ success: false, error: 'Укажите кандидата или бланк' });
  } catch (err) {
    fail(res, err, 'Ошибка загрузки руководителей');
  }
};

const responsibleOptions = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!isDecider(await buildActor(req))) {
      res.status(403).json({ success: false, error: 'Назначает руководитель ОУП' });
      return;
    }
    res.json({ success: true, data: await listOnboardingResponsibleOptions() });
  } catch (err) {
    fail(res, err, 'Ошибка загрузки сотрудников отдела кадров');
  }
};

/** POST / — «Принял оффер»: кандидат → «Принят» и бланк руководителю одной транзакцией. */
const create = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, error: firstIssue(parsed.error) });
    return;
  }
  try {
    const context = await loadCandidateContext(parsed.data.candidate_id);
    if (!context) {
      res.status(404).json({ success: false, error: 'Кандидат не найден' });
      return;
    }
    if (!(await canWorkHiringRequest(req, context.request_id))) {
      res.status(403).json({ success: false, error: 'Статус кандидата меняет рекрутер заявки или руководитель отдела кадров' });
      return;
    }
    const result = await createOnboardingFromCandidate({
      candidateId: parsed.data.candidate_id,
      startDate: parsed.data.start_date,
      managerUserId: parsed.data.manager_user_id,
      actorUserId: req.user.id,
    });
    await finish(req, res, result, [parsed.data.manager_user_id], result.changed ? 201 : 200);
  } catch (err) {
    fail(res, err, 'Ошибка создания бланка приёма');
  }
};

const withForm = (
  action: (req: AuthenticatedRequest, formId: number, actor: IOnboardingActor) => Promise<
    { result: IOnboardingActionResult; accessChangedFor?: Array<string | null | undefined> } | { error: string }
  >,
  fallback: string,
) => async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const formId = parseId(req.params.id);
  if (!formId) {
    res.status(400).json({ success: false, error: 'Некорректный бланк' });
    return;
  }
  try {
    const actor = await buildActor(req);
    const form = await loadOnboardingForm(formId);
    if (!form || !canViewForm(actor, form)) {
      res.status(404).json({ success: false, error: 'Бланк не найден' });
      return;
    }
    const outcome = await action(req, formId, actor);
    if ('error' in outcome) {
      res.status(400).json({ success: false, error: outcome.error });
      return;
    }
    await finish(req, res, outcome.result, outcome.accessChangedFor);
  } catch (err) {
    fail(res, err, fallback);
  }
};

const saveDraft = withForm(async (req, formId, actor) => {
  const parsed = draftSchema.safeParse(req.body);
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  const { version, ...patch } = parsed.data;
  return { result: await saveOnboardingDraft(formId, actor, version, patch as OnboardingDraftPatch) };
}, 'Ошибка сохранения бланка');

const submit = withForm(async (req, formId, actor) => {
  const version = typeof req.body?.version === 'string' ? req.body.version : null;
  return { result: await submitOnboardingForm(formId, actor, version) };
}, 'Ошибка отправки бланка');

const returnForm = withForm(async (req, formId, actor) => {
  const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';
  if (comment.length < 3) return { error: 'Напишите, что исправить' };
  if (comment.length > 2000) return { error: 'Комментарий не длиннее 2000 символов' };
  return { result: await returnOnboardingForm(formId, actor, comment) };
}, 'Ошибка возврата бланка');

const approve = withForm(async (req, formId, actor) => {
  const parsed = userIdSchema('Выберите ответственного').safeParse(req.body?.responsible_user_id);
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await approveOnboardingForm(formId, actor, parsed.data), accessChangedFor: [parsed.data] };
}, 'Ошибка согласования бланка');

const setResponsible = withForm(async (req, formId, actor) => {
  const parsed = userIdSchema('Выберите ответственного').safeParse(req.body?.responsible_user_id);
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await setOnboardingResponsible(formId, actor, parsed.data), accessChangedFor: [parsed.data] };
}, 'Ошибка назначения ответственного');

const complete = withForm(async (_req, formId, actor) => (
  { result: await completeOnboardingForm(formId, actor) }
), 'Ошибка отметки «Оформлен»');

const cancel = withForm(async (req, formId, actor) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length > 1000) return { error: 'Причина не длиннее 1000 символов' };
  return { result: await cancelOnboardingForm(formId, actor, reason || null) };
}, 'Ошибка отмены бланка');

const changeManager = withForm(async (req, formId, actor) => {
  const parsed = userIdSchema('Выберите руководителя').safeParse(req.body?.manager_user_id);
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await changeOnboardingManager(formId, actor, parsed.data), accessChangedFor: [parsed.data] };
}, 'Ошибка смены руководителя');

const downloadDocx = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const formId = parseId(req.params.id);
  if (!formId) {
    res.status(400).json({ success: false, error: 'Некорректный бланк' });
    return;
  }
  try {
    const actor = await buildActor(req);
    const form = await loadOnboardingForm(formId);
    if (!form || !canViewForm(actor, form)) {
      res.status(404).json({ success: false, error: 'Бланк не найден' });
      return;
    }
    const { can_see_salary: canSeeSalary } = resolveOnboardingCaps(actor, form);
    const buffer = await buildOnboardingDocx(form, canSeeSalary);
    const fileName = buildOnboardingDocxFileName(form);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', `attachment; filename="blank.docx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(buffer);
  } catch (err) {
    fail(res, err, 'Ошибка выгрузки Word');
  }
};

export const hiringOnboardingController = {
  requireEnabled,
  list,
  getById,
  managerOptions,
  responsibleOptions,
  create,
  saveDraft,
  submit,
  returnForm,
  approve,
  setResponsible,
  complete,
  cancel,
  changeManager,
  downloadDocx,
};
