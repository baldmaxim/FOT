/**
 * Бланк заявки на приём на работу (миграции 399, 401, 408) — /api/hiring-onboarding.
 *
 * Флаг выключен — 404 на всё (гард маршрута). Видимость бланка — hiring-onboarding-access.service, права действий —
 * resolveOnboardingCaps и проверки в сервисах действий; зарплату (п. 11–12) без права вырезает сервер — и в карточке,
 * и в Word. Каждое действие с бланком несёт version: решение из устаревшего окна — 409.
 */
import type { Response } from 'express';
import { z } from 'zod';

import {
  getRequestOnboardingScope,
  isHiringOnboardingEnabled,
  isHrHeadEmployee,
  loadOnboardingApprover,
} from '../services/hiring-onboarding-access.service.js';
import {
  changeOnboardingManager,
  createOnboardingFromCandidate,
  decideOnboardingForm,
  OnboardingError,
  saveOnboardingDraft,
  submitOnboardingForm,
  type IOnboardingActionResult,
  type OnboardingDraftPatch,
} from '../services/hiring-onboarding-actions.service.js';
import {
  acceptOnboardingOffer,
  CANCEL_CANDIDATE_STATUSES,
  cancelOnboardingForm,
  changeOnboardingStartDate,
  completeOnboardingForm,
  declineOnboardingOffer,
  scheduleOnboarding,
} from '../services/hiring-onboarding-offer.service.js';
import { passOnboardingToApprover, returnOnboardingByHr } from '../services/hiring-onboarding-review.service.js';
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
  isScheduler,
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
import {
  commentSchema,
  createSchema,
  draftSchema,
  reasonSchema,
  scheduleSchema,
  startDateSchema,
  userIdSchema,
  versionSchema,
} from './hiring-onboarding.schemas.js';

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
  const [scope, isHrHead, manage, approver] = await Promise.all([
    getRequestOnboardingScope(req),
    isHrHeadEmployee(req.user.employee_id),
    canManageHiring(req),
    loadOnboardingApprover(),
  ]);
  return {
    userId: req.user.id,
    employeeId: req.user.employee_id ?? null,
    isAdmin: !!req.user.is_admin,
    scope,
    isHrHead,
    isHrAdmin: req.user.role_code === 'hr_admin',
    isApprover: approver?.user_id === req.user.id,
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
  const [events, approver] = await Promise.all([listOnboardingEvents(formId), loadOnboardingApprover()]);
  return {
    ...redactOnboardingForm(form, caps.can_see_salary),
    caps,
    // До отправки — кому уйдёт бланк; на согласовании — кто решает сейчас (замена в настройках — сразу новый).
    current_approver_name: approver?.full_name ?? null,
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
    const forms = await listOnboardingForms(actor.scope, actor.userId, actor.employeeId);
    const data = forms.map(form => {
      const caps = resolveOnboardingCaps(actor, form);
      return { ...redactOnboardingForm(form, caps.can_see_salary), caps };
    });
    res.json({
      success: true,
      data,
      meta: {
        scope: actor.scope,
        is_approver: actor.isApprover,
        can_schedule: isScheduler(actor),
        user_id: actor.userId,
      },
    });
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
    // Список кадровиков нужен тому, кто назначает оформление, — руководителю ОУП, а не согласующему.
    if (!isScheduler(await buildActor(req))) {
      res.status(403).json({ success: false, error: 'Назначает руководитель ОУП' });
      return;
    }
    res.json({ success: true, data: await listOnboardingResponsibleOptions() });
  } catch (err) {
    fail(res, err, 'Ошибка загрузки сотрудников отдела кадров');
  }
};

/** POST / — «Согласовать оффер»: кандидат → «Оффер» и бланк руководителю одной транзакцией. */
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
      res.status(403).json({ success: false, error: 'Согласование оффера запускает рекрутер заявки или руководитель отдела кадров' });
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

/** Тело действия: version обязателен + поля действия. */
const parseAction = <T extends z.ZodRawShape>(req: AuthenticatedRequest, shape: T) => (
  z.object({ version: versionSchema, ...shape }).safeParse(req.body ?? {})
);

const submit = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, {});
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await submitOnboardingForm(formId, actor, parsed.data.version) };
}, 'Ошибка отправки бланка');

// Проверка кадров (миграция 408): кадровый админ или админ — передать согласующему или вернуть руководителю.
const hrPass = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, {});
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await passOnboardingToApprover(formId, actor, parsed.data.version) };
}, 'Ошибка передачи бланка на согласование');

const hrReturn = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { comment: commentSchema(3, 'Напишите, что исправить') });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await returnOnboardingByHr(formId, actor, parsed.data.version, parsed.data.comment) };
}, 'Ошибка возврата бланка');

const approve = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, {});
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await decideOnboardingForm(formId, actor, parsed.data.version, 'approve') };
}, 'Ошибка согласования бланка');

const returnForm = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { comment: commentSchema(3, 'Напишите, что исправить') });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await decideOnboardingForm(formId, actor, parsed.data.version, 'return', parsed.data.comment) };
}, 'Ошибка возврата бланка');

const reject = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { comment: commentSchema(3, 'Напишите, почему не согласован') });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await decideOnboardingForm(formId, actor, parsed.data.version, 'reject', parsed.data.comment) };
}, 'Ошибка решения по бланку');

const offerAccepted = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { start_date: startDateSchema });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await acceptOnboardingOffer(formId, actor, parsed.data.version, parsed.data.start_date) };
}, 'Ошибка отметки «Принял оффер»');

const offerDeclined = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { reason: reasonSchema });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await declineOnboardingOffer(formId, actor, parsed.data.version, parsed.data.reason ?? null) };
}, 'Ошибка отметки «Отказался»');

const changeStartDate = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { start_date: startDateSchema });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await changeOnboardingStartDate(formId, actor, parsed.data.version, parsed.data.start_date) };
}, 'Ошибка смены даты выхода');

const schedule = withForm(async (req, formId, actor) => {
  const parsed = scheduleSchema.safeParse(req.body ?? {});
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  const { version, responsible_user_id: responsibleUserId, date, time } = parsed.data;
  return {
    result: await scheduleOnboarding(formId, actor, version, { responsibleUserId, date, time }),
    accessChangedFor: [responsibleUserId],
  };
}, 'Ошибка назначения оформления');

const complete = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, {});
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return { result: await completeOnboardingForm(formId, actor, parsed.data.version) };
}, 'Ошибка отметки «Оформлен»');

const cancel = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, {
    reason: reasonSchema,
    candidate_status: z.enum(CANCEL_CANDIDATE_STATUSES, {
      errorMap: () => ({ message: 'Выберите, что с кандидатом: «Оффер», «Резерв» или «Отказ»' }),
    }),
  });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  const { version, reason, candidate_status: candidateStatus } = parsed.data;
  return { result: await cancelOnboardingForm(formId, actor, version, reason ?? null, candidateStatus) };
}, 'Ошибка отмены бланка');

const changeManager = withForm(async (req, formId, actor) => {
  const parsed = parseAction(req, { manager_user_id: userIdSchema('Выберите руководителя') });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  return {
    result: await changeOnboardingManager(formId, actor, parsed.data.version, parsed.data.manager_user_id),
    accessChangedFor: [parsed.data.manager_user_id],
  };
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
  hrPass,
  hrReturn,
  approve,
  returnForm,
  reject,
  offerAccepted,
  offerDeclined,
  changeStartDate,
  schedule,
  complete,
  cancel,
  changeManager,
  downloadDocx,
};
