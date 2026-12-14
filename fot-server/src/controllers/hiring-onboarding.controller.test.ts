import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: vi.fn(async () => 1),
  withTransaction: vi.fn(),
}));

const m = vi.hoisted(() => ({
  scope: vi.fn(async () => 'it' as 'full' | 'it' | 'participant' | null),
  loadForm: vi.fn(async (): Promise<unknown> => null),
  events: vi.fn(async (): Promise<unknown[]> => []),
  cancel: vi.fn(async () => ({ formId: 7, changed: true, notifications: [] })),
  decide: vi.fn(async () => ({ formId: 7, changed: true, notifications: [] })),
  hrPass: vi.fn(async () => ({ formId: 7, changed: true, notifications: [] })),
  hrReturn: vi.fn(async () => ({ formId: 7, changed: true, notifications: [] })),
  docx: vi.fn(async () => Buffer.from('docx')),
}));

vi.mock('../services/hiring-onboarding-access.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/hiring-onboarding-access.service.js')>()),
  getRequestOnboardingScope: m.scope,
  isHrHeadEmployee: vi.fn(async () => false),
  loadOnboardingApprover: vi.fn(async () => ({ user_id: 'approver', full_name: 'Согласующий' })),
  isHiringOnboardingEnabled: vi.fn(async () => true),
}));
vi.mock('../services/hiring-onboarding.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/hiring-onboarding.service.js')>()),
  loadOnboardingForm: m.loadForm,
  listOnboardingEvents: m.events,
}));
vi.mock('../services/hiring-onboarding-actions.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/hiring-onboarding-actions.service.js')>()),
  decideOnboardingForm: m.decide,
}));
vi.mock('../services/hiring-onboarding-offer.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/hiring-onboarding-offer.service.js')>()),
  cancelOnboardingForm: m.cancel,
}));
vi.mock('../services/hiring-onboarding-review.service.js', () => ({
  passOnboardingToApprover: m.hrPass,
  returnOnboardingByHr: m.hrReturn,
}));
vi.mock('../services/hiring-manage-rights.service.js', () => ({
  canManageHiring: vi.fn(async () => false),
  canWorkHiringRequest: vi.fn(async () => false),
}));
vi.mock('../services/hiring-onboarding-notify.service.js', () => ({ dispatchOnboardingNotifications: vi.fn() }));
vi.mock('../services/hiring-onboarding-docx.service.js', () => ({
  buildOnboardingDocx: m.docx,
  buildOnboardingDocxFileName: () => 'Бланк.docx',
}));
vi.mock('../socket/io-instance.js', () => ({ getIo: () => null }));

import { OnboardingError } from '../services/hiring-onboarding-actions.service.js';
import { hiringOnboardingController as ctrl } from './hiring-onboarding.controller.js';

const ME = '11111111-1111-4111-8111-111111111111';

const makeForm = (patch: Record<string, unknown> = {}) => ({
  id: 7, request_id: 1, candidate_id: 3, status: 'approved',
  manager_user_id: 'manager', created_by: 'recruiter', recruiter_user_ids: ['recruiter'],
  approver_user_id: 'approver', responsible_user_id: null, decided_by: null,
  offer_accepted_at: null, salary_probation: '90000.00', salary_main: '100000.00',
  salary_base_part: null, salary_bonus_part: null, return_comment: 'оклад 100 000', cancel_reason: null,
  version: 'v1',
  ...patch,
});

const makeReq = (params: Record<string, string>, body: unknown = {}, roleCode = 'office') => ({
  params, body, query: {}, user: { id: ME, employee_id: 1122, is_admin: false, role_code: roleCode },
} as unknown as AuthenticatedRequest);

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status: vi.fn((code: number) => { res.statusCode = code; return res; }),
    json: vi.fn((body: unknown) => { res.body = body; return res; }),
    setHeader: vi.fn(),
    end: vi.fn(),
  };
  return res;
};

const call = async (handler: (req: AuthenticatedRequest, res: Response) => Promise<void>, req: AuthenticatedRequest) => {
  const res = makeRes();
  await handler(req, res as unknown as Response);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  m.scope.mockResolvedValue('it');
  m.loadForm.mockResolvedValue(makeForm());
  m.events.mockResolvedValue([]);
});

describe('hiring-onboarding.controller: ИТ видит бланк только после «Принял оффер»', () => {
  it('до «Принял оффер» — 404 на карточку, Word и действие; сервис действия не вызывается', async () => {
    expect((await call(ctrl.getById, makeReq({ id: '7' }))).statusCode).toBe(404);
    expect((await call(ctrl.downloadDocx, makeReq({ id: '7' }))).statusCode).toBe(404);
    const cancel = await call(ctrl.cancel, makeReq({ id: '7' }, { version: 'v1', candidate_status: 'reject' }));
    expect(cancel.statusCode).toBe(404);
    expect(m.docx).not.toHaveBeenCalled();
    expect(m.cancel).not.toHaveBeenCalled();
    expect((await call(ctrl.hrPass, makeReq({ id: '7' }, { version: 'v1' }))).statusCode).toBe(404);
    expect(m.hrPass).not.toHaveBeenCalled();
  });

  it('после «Принял оффер» — карточка без зарплаты и без текстов комментариев, Word без зарплаты', async () => {
    m.loadForm.mockResolvedValue(makeForm({ status: 'scheduled', offer_accepted_at: '2026-12-09T10:00:00Z' }));
    m.events.mockResolvedValue([
      { id: 1, kind: 'returned', body: 'оклад 100 000', author_name: 'Согласующий', created_at: 'x' },
      { id: 2, kind: 'scheduled', body: '2026-12-15 10:00', author_name: 'ОУП', created_at: 'x' },
    ]);
    const res = await call(ctrl.getById, makeReq({ id: '7' }));
    expect(res.statusCode).toBe(200);
    const data = (res.body as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      salary_main: null, salary_probation: null, return_comment: null, salary_hidden: true,
    });
    expect((data.events as Array<{ body: string | null }>).map(ev => ev.body)).toEqual([null, '2026-12-15 10:00']);
    expect((data.caps as Record<string, boolean>).can_cancel).toBe(false);

    await call(ctrl.downloadDocx, makeReq({ id: '7' }));
    expect(m.docx).toHaveBeenCalledWith(expect.anything(), false);
  });
});

describe('hiring-onboarding.controller: проверка ввода действий', () => {
  beforeEach(() => {
    m.scope.mockResolvedValue('full');
  });

  it('отмена без выбора статуса кандидата — 400, сервис не вызывается', async () => {
    const res = await call(ctrl.cancel, makeReq({ id: '7' }, { version: 'v1', reason: 'ошибка' }));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: expect.stringContaining('что с кандидатом') });
    expect(m.cancel).not.toHaveBeenCalled();
  });

  it('отмена со статусом кандидата — в сервис уходят версия, причина и статус', async () => {
    const res = await call(ctrl.cancel, makeReq({ id: '7' }, { version: 'v1', reason: '', candidate_status: 'reserve' }));
    expect(res.statusCode).toBe(200);
    expect(m.cancel).toHaveBeenCalledWith(7, expect.objectContaining({ userId: ME }), 'v1', null, 'reserve');
  });

  it('действие без version — 400 «Обновите страницу», решение не принимается', async () => {
    const res = await call(ctrl.approve, makeReq({ id: '7' }, {}));
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: expect.stringContaining('Обновите страницу') });
    expect(m.decide).not.toHaveBeenCalled();
  });

  it('пустые поля — сообщения по-русски, а не «Required» zod', async () => {
    const create = await call(ctrl.create, makeReq({}, {}));
    expect(create.statusCode).toBe(400);
    expect(create.body).toMatchObject({ error: 'Не выбран кандидат' });
    const noManager = await call(ctrl.create, makeReq({}, { candidate_id: 3, start_date: new Date().toISOString().slice(0, 10) }));
    expect(noManager.body).toMatchObject({ error: 'Выберите руководителя' });
    m.scope.mockResolvedValue('full');
    const schedule = await call(ctrl.schedule, makeReq({ id: '7' }, { version: 'v1', responsible_user_id: ME, date: '2026-12-15' }));
    expect(schedule.statusCode).toBe(400);
    expect(schedule.body).toMatchObject({ error: 'Укажите время оформления' });
    const ret = await call(ctrl.returnForm, makeReq({ id: '7' }, { version: 'v1' }));
    expect(ret.body).toMatchObject({ error: 'Напишите, что исправить' });
  });

  it('проверка кадров: «Вернуть» без комментария — 400; «Передать» — версия и роль «Кадровый админ» уходят в сервис', async () => {
    m.loadForm.mockResolvedValue(makeForm({ status: 'hr_review' }));
    const noComment = await call(ctrl.hrReturn, makeReq({ id: '7' }, { version: 'v1' }, 'hr_admin'));
    expect(noComment.statusCode).toBe(400);
    expect(noComment.body).toMatchObject({ error: 'Напишите, что исправить' });
    expect(m.hrReturn).not.toHaveBeenCalled();

    const ret = await call(ctrl.hrReturn, makeReq({ id: '7' }, { version: 'v1', comment: '  Уточните оклад ' }, 'hr_admin'));
    expect(ret.statusCode).toBe(200);
    expect(m.hrReturn).toHaveBeenCalledWith(7, expect.objectContaining({ isHrAdmin: true }), 'v1', 'Уточните оклад');

    const pass = await call(ctrl.hrPass, makeReq({ id: '7' }, { version: 'v1' }, 'hr_admin'));
    expect(pass.statusCode).toBe(200);
    expect(m.hrPass).toHaveBeenCalledWith(7, expect.objectContaining({ userId: ME, isHrAdmin: true }), 'v1');
    const caps = ((pass.body as { data: { form: { caps: Record<string, boolean> } } }).data.form.caps);
    expect(caps.can_hr_review).toBe(true);

    await call(ctrl.hrPass, makeReq({ id: '7' }, { version: 'v1' }));
    expect(m.hrPass).toHaveBeenLastCalledWith(7, expect.objectContaining({ isHrAdmin: false }), 'v1');
  });

  it('устаревшая версия: 409 сервиса уходит клиенту как есть', async () => {
    m.decide.mockRejectedValueOnce(new OnboardingError(409, 'Бланк изменён в другом окне'));
    const res = await call(ctrl.approve, makeReq({ id: '7' }, { version: 'old' }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ success: false, error: 'Бланк изменён в другом окне' });
  });
});
