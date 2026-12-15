import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Контроллер паузы (миграция 417) без БД: права, разбор тела, коды ошибок. SQL паузы — в hiring-request-pause.pg.test.ts.

const db = vi.hoisted(() => ({
  queryOne: vi.fn(async (): Promise<unknown> => null),
  tx: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({})),
}));
vi.mock('../config/postgres.js', () => ({ queryOne: db.queryOne, withTransaction: db.tx }));

const rights = vi.hoisted(() => ({ canWork: vi.fn(async () => true) }));
vi.mock('../services/hiring-manage-rights.service.js', () => ({ canWorkHiringRequest: rights.canWork }));

const svc = vi.hoisted(() => ({
  pause: vi.fn(async (): Promise<void> => undefined),
  resume: vi.fn(async (): Promise<unknown> => ({ to_stage: 'in_progress', paused_days: 3, deadline_before: null, deadline_after: null })),
  search: vi.fn(async (): Promise<unknown[]> => []),
  suggest: vi.fn(async (): Promise<unknown[]> => []),
}));
vi.mock('../services/hiring-request-pause.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/hiring-request-pause.service.js')>();
  return {
    ...actual,
    pauseRequestTx: svc.pause,
    resumeRequestTx: svc.resume,
    searchPausePeople: svc.search,
    suggestPausePeople: svc.suggest,
  };
});

import { HiringPauseError } from '../services/hiring-request-pause.service.js';
import { hiringRequestPauseController as c } from './hiring-request-pause.controller.js';

const makeReq = (o: { id?: string; body?: unknown; query?: Record<string, string> } = {}): AuthenticatedRequest => ({
  params: { id: o.id ?? '7' },
  query: o.query ?? {},
  body: o.body ?? {},
  user: { id: 'u1', employee_id: 12, is_admin: false },
} as unknown as AuthenticatedRequest);

const makeRes = () => {
  const res = { _status: 200, _json: null as unknown } as Response & { _status: number; _json: unknown };
  res.status = vi.fn((s: number) => { res._status = s; return res; }) as unknown as Response['status'];
  res.json = vi.fn((j: unknown) => { res._json = j; return res; }) as unknown as Response['json'];
  return res;
};

const PAUSE_BODY = { paused_on: '2026-12-01', paused_by_employee_id: 11, reason: '  Заморозили штат  ' };

beforeEach(() => {
  vi.clearAllMocks();
  rights.canWork.mockResolvedValue(true);
  db.queryOne.mockResolvedValue(null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('pause', () => {
  it('передаёт в сервис дату, сотрудника, причину без пробелов и автора', async () => {
    const res = makeRes();
    await c.pause(makeReq({ body: PAUSE_BODY }), res);
    expect(res._json).toEqual({ success: true });
    expect(svc.pause).toHaveBeenCalledWith({}, expect.objectContaining({
      requestId: 7, pausedOn: '2026-12-01', pausedByEmployeeId: 11, reason: 'Заморозили штат', actorUserId: 'u1',
    }));
  });

  it('пустая причина — NULL', async () => {
    await c.pause(makeReq({ body: { ...PAUSE_BODY, reason: '   ' } }), makeRes());
    expect(svc.pause).toHaveBeenCalledWith({}, expect.objectContaining({ reason: null }));
  });

  it('без права работать с заявкой — 403, сервис не вызывается', async () => {
    rights.canWork.mockResolvedValue(false);
    const res = makeRes();
    await c.pause(makeReq({ body: PAUSE_BODY }), res);
    expect(res._status).toBe(403);
    expect(svc.pause).not.toHaveBeenCalled();
  });

  it.each([
    ['некорректный id', { id: 'abc', body: PAUSE_BODY }],
    ['дата не ISO', { body: { ...PAUSE_BODY, paused_on: '01.12.2026' } }],
    ['несуществующая дата', { body: { ...PAUSE_BODY, paused_on: '2026-02-30' } }],
    ['без сотрудника', { body: { paused_on: '2026-12-01' } }],
    ['слишком длинная причина', { body: { ...PAUSE_BODY, reason: 'x'.repeat(1001) } }],
  ])('400: %s', async (_name, req) => {
    const res = makeRes();
    await c.pause(makeReq(req), res);
    expect(res._status).toBe(400);
    expect(svc.pause).not.toHaveBeenCalled();
  });

  it('ошибка паузы — её статус и текст', async () => {
    svc.pause.mockRejectedValueOnce(new HiringPauseError(409, 'Заявка уже приостановлена'));
    const res = makeRes();
    await c.pause(makeReq({ body: PAUSE_BODY }), res);
    expect(res._status).toBe(409);
    expect(res._json).toEqual({ success: false, error: 'Заявка уже приостановлена' });
  });

  it('прочая ошибка — 500, а не зависший запрос', async () => {
    svc.pause.mockRejectedValueOnce(new Error('db down'));
    const res = makeRes();
    await c.pause(makeReq({ body: PAUSE_BODY }), res);
    expect(res._status).toBe(500);
  });
});

describe('resume', () => {
  it('отдаёт итог: этап и сдвиг дедлайна', async () => {
    const res = makeRes();
    await c.resume(makeReq({ body: { resumed_on: '2026-12-10' } }), res);
    expect(svc.resume).toHaveBeenCalledWith({}, expect.objectContaining({ requestId: 7, resumedOn: '2026-12-10', actorUserId: 'u1' }));
    expect(res._json).toMatchObject({ success: true, data: { to_stage: 'in_progress', paused_days: 3 } });
  });

  it('400 без даты; 403 без права', async () => {
    const bad = makeRes();
    await c.resume(makeReq({ body: {} }), bad);
    expect(bad._status).toBe(400);
    rights.canWork.mockResolvedValue(false);
    const denied = makeRes();
    await c.resume(makeReq({ body: { resumed_on: '2026-12-10' } }), denied);
    expect(denied._status).toBe(403);
    expect(svc.resume).not.toHaveBeenCalled();
  });

  it('повторное возобновление — 409 от сервиса', async () => {
    svc.resume.mockRejectedValueOnce(new HiringPauseError(409, 'Заявка не приостановлена'));
    const res = makeRes();
    await c.resume(makeReq({ body: { resumed_on: '2026-12-10' } }), res);
    expect(res._status).toBe(409);
  });
});

describe('pausePeople', () => {
  it('с q — поиск по ФИО, заявка не читается', async () => {
    await c.pausePeople(makeReq({ query: { q: ' снаб ' } }), makeRes());
    expect(svc.search).toHaveBeenCalledWith('снаб');
    expect(db.queryOne).not.toHaveBeenCalled();
  });

  it('без q — подсказки по заявке и текущему сотруднику', async () => {
    db.queryOne.mockResolvedValueOnce({ author_employee_id: 10, department_id: 'd1' });
    await c.pausePeople(makeReq(), makeRes());
    expect(svc.suggest).toHaveBeenCalledWith({ author_employee_id: 10, department_id: 'd1' }, 12);
  });

  it('404, если заявки нет; 403 без права', async () => {
    const missing = makeRes();
    await c.pausePeople(makeReq(), missing);
    expect(missing._status).toBe(404);
    rights.canWork.mockResolvedValue(false);
    const denied = makeRes();
    await c.pausePeople(makeReq({ query: { q: 'снаб' } }), denied);
    expect(denied._status).toBe(403);
    expect(svc.search).not.toHaveBeenCalled();
  });
});
