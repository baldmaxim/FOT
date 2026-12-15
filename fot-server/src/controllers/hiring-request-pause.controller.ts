import type { Response } from 'express';
import { z } from 'zod';
import { queryOne, withTransaction } from '../config/postgres.js';
import { canWorkHiringRequest } from '../services/hiring-manage-rights.service.js';
import {
  HiringPauseError,
  isIsoDate,
  pauseRequestTx,
  resumeRequestTx,
  searchPausePeople,
  suggestPausePeople,
} from '../services/hiring-request-pause.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import type { AuthenticatedRequest } from '../types/index.js';

const REASON_MAX = 1000;

const parseId = (raw: string): number | null => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const pauseSchema = z.object({
  paused_on: z.string().refine(isIsoDate, 'Некорректная дата паузы'),
  paused_by_employee_id: z.coerce.number().int().positive(),
  reason: z.string().max(REASON_MAX).optional().nullable(),
});

const resumeSchema = z.object({
  resumed_on: z.string().refine(isIsoDate, 'Некорректная дата возобновления'),
});

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;

/** Express 4 не ловит отказ промиса: ошибка паузы — её статус, прочее — 500 в лог, а не зависший запрос. */
const handle = (fn: Handler): Handler => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof HiringPauseError) {
      res.status(err.status).json({ success: false, error: err.message });
      return;
    }
    console.error('hiring-request pause error:', err);
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
  }
};

/** «Приостановить»: отдел подбора (как смена этапа). */
const pause = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ success: false, error: 'Некорректный id' }); return; }
  if (!(await canWorkHiringRequest(req, id))) { res.status(403).json({ success: false, error: 'Нет прав на приостановку' }); return; }
  const parsed = pauseSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Некорректные поля' });
    return;
  }
  const reason = parsed.data.reason?.trim() || null;
  await withTransaction(client => pauseRequestTx(client, {
    requestId: id,
    pausedOn: parsed.data.paused_on,
    pausedByEmployeeId: parsed.data.paused_by_employee_id,
    reason,
    actorUserId: req.user.id,
    today: moscowTodayIso(),
  }));
  res.json({ success: true });
};

/** «Возобновить»: возврат на этап до паузы, дедлайн + дни паузы. */
const resume = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ success: false, error: 'Некорректный id' }); return; }
  if (!(await canWorkHiringRequest(req, id))) { res.status(403).json({ success: false, error: 'Нет прав на возобновление' }); return; }
  const parsed = resumeSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Некорректная дата' });
    return;
  }
  const data = await withTransaction(client => resumeRequestTx(client, {
    requestId: id,
    resumedOn: parsed.data.resumed_on,
    actorUserId: req.user.id,
    today: moscowTodayIso(),
  }));
  res.json({ success: true, data });
};

/** «Кто приостановил»: без q — подсказки по заявке, с q (от 2 букв) — поиск по ФИО среди работающих. */
const pausePeople = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ success: false, error: 'Некорректный id' }); return; }
  if (!(await canWorkHiringRequest(req, id))) { res.status(403).json({ success: false, error: 'Нет прав' }); return; }
  const term = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (term.length > 0) {
    res.json({ success: true, data: await searchPausePeople(term) });
    return;
  }
  const request = await queryOne<{ author_employee_id: number | null; department_id: string | null }>(
    `SELECT author_employee_id, department_id::text AS department_id FROM hiring_requests WHERE id = $1`, [id],
  );
  if (!request) { res.status(404).json({ success: false, error: 'Заявка не найдена' }); return; }
  res.json({ success: true, data: await suggestPausePeople(request, req.user.employee_id ?? null) });
};

export const hiringRequestPauseController = {
  pause: handle(pause),
  resume: handle(resume),
  pausePeople: handle(pausePeople),
};
