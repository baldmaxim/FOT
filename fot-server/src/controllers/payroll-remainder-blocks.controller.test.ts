import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

// «Блокировка премии» (420): права (журнал / правка ведомостей 1С), разбор тела (месяцы, причина, лишние поля), ответы
// сервиса (пересечение, нет сотрудника, нет записи), аудит той же транзакцией. Запись и EXCLUDE — payroll-remainder-1c.pg.test.ts.

const mocks = vi.hoisted(() => ({
  canEdit: vi.fn(),
  canView: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  month: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../services/payroll/payroll-1c-payouts.access.js', () => ({
  canEditPayouts1c: mocks.canEdit,
  canViewPayouts1cJournal: mocks.canView,
}));
vi.mock('../services/payroll/payroll-remainder-blocks.service.js', () => ({
  listRemainderBlocks: mocks.list,
  getRemainderBlock: mocks.get,
  addRemainderBlock: mocks.add,
  updateRemainderBlock: mocks.update,
  deleteRemainderBlock: mocks.remove,
  blockRemainderMonth: mocks.month,
}));
vi.mock('../services/audit.service.js', () => ({ auditService: { logFromRequestWithClient: mocks.log } }));

import type { AuthenticatedRequest } from '../types/index.js';
import { payrollRemainderBlocksController as controller } from './payroll-remainder-blocks.controller.js';

const makeReq = (body: unknown = {}, params: Record<string, string> = {}): AuthenticatedRequest => ({
  body, params, query: {}, user: { id: 'u-1' }, headers: {}, socket: {},
}) as unknown as AuthenticatedRequest;

const makeRes = () => {
  const response = {
    statusCode: 200,
    payload: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any };
};

const ROW = {
  id: 7, employee_id: 11, full_name: 'Блокова Анна', department: null, position: null, date_from: '2026-12-01', date_to: null,
  comment: 'до проверки', created_by_name: 'Бухгалтер', created_at: '2026-12-15T10:00:00Z',
};
const CLIENT = { query: vi.fn() };

describe('payroll-remainder-blocks.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canEdit.mockResolvedValue(true);
    mocks.canView.mockResolvedValue(true);
    mocks.get.mockResolvedValue(ROW);
  });

  it('без права — 403, сервис не зовётся; список — журнал, правка — правка ведомостей', async () => {
    mocks.canEdit.mockResolvedValue(false);
    mocks.canView.mockResolvedValue(false);
    const responses = [makeRes(), makeRes(), makeRes(), makeRes(), makeRes()];
    await controller.list(makeReq(), responses[0]);
    await controller.add(makeReq({ employee_id: 11, month_from: '2026-12', comment: 'x' }), responses[1]);
    await controller.update(makeReq({ month_from: '2026-12', comment: 'x' }, { id: '7' }), responses[2]);
    await controller.remove(makeReq({}, { id: '7' }), responses[3]);
    await controller.blockMonth(makeReq({ month: '2026-12', employee_ids: [11], comment: 'x' }), responses[4]);
    expect(responses.map(res => res.statusCode)).toEqual([403, 403, 403, 403, 403]);
    for (const fn of [mocks.list, mocks.add, mocks.update, mocks.remove, mocks.month]) expect(fn).not.toHaveBeenCalled();

    // Журнал без правки: список есть, can_edit — false.
    mocks.canView.mockResolvedValue(true);
    mocks.list.mockResolvedValue([ROW]);
    const list = makeRes();
    await controller.list(makeReq(), list);
    expect(list.payload).toEqual({ success: true, data: [ROW], can_edit: false });
  });

  it('добавление: месяцы → даты, причина без пробелов по краям, аудит в транзакции', async () => {
    mocks.add.mockImplementation(async (_id: number, _input: unknown, _actor: string, audit: (client: unknown, row: unknown) => Promise<void>) => {
      await audit(CLIENT, ROW);
      return { row: ROW, created: true };
    });
    const res = makeRes();
    await controller.add(makeReq({ employee_id: 11, month_from: '2026-12', month_to: '2027-02', comment: '  до проверки ' }), res);
    expect(mocks.add).toHaveBeenCalledWith(11, { date_from: '2026-12-01', date_to: '2027-02-28', comment: 'до проверки' }, 'u-1', expect.any(Function));
    expect(res.payload).toEqual({ success: true, data: ROW });
    expect(mocks.log).toHaveBeenCalledWith(CLIENT, expect.anything(), 'u-1', 'PAYROLL_REMAINDER_BLOCK_ADDED', expect.objectContaining({
      entityType: 'payroll_remainder_block', entityId: '7', details: expect.objectContaining({ employee_id: 11, comment: 'до проверки' }),
    }));
  });

  it('добавление: без причины, «по» раньше «с», лишнее поле — 400; пересечение — 409; нет сотрудника — 404', async () => {
    const cases = [
      { employee_id: 11, month_from: '2026-12', comment: '   ' },
      { employee_id: 11, month_from: '2026-12' },
      { employee_id: 11, month_from: '2026-12', month_to: '2026-11', comment: 'x' },
      { employee_id: 11, month_from: '2026-12', comment: 'x', date_to: null },
      { employee_id: 11, month_from: '2026-13', comment: 'x' },
    ];
    for (const body of cases) {
      const res = makeRes();
      await controller.add(makeReq(body), res);
      expect(res.statusCode).toBe(400);
    }
    expect(mocks.add).not.toHaveBeenCalled();
    mocks.add.mockResolvedValueOnce('overlap').mockResolvedValueOnce('no_employee');
    const overlap = makeRes();
    await controller.add(makeReq({ employee_id: 11, month_from: '2026-12', comment: 'x' }), overlap);
    expect([overlap.statusCode, overlap.payload.code]).toEqual([409, 'REMAINDER_BLOCK_OVERLAP']);
    const missing = makeRes();
    await controller.add(makeReq({ employee_id: 999, month_from: '2026-12', comment: 'x' }), missing);
    expect(missing.statusCode).toBe(404);
  });

  it('правка: «было → стало» в аудите; нет записи — 404; удаление — аудит строки', async () => {
    const after = { ...ROW, date_to: '2026-12-31' };
    mocks.update.mockImplementation(async (_id: number, _input: unknown, audit: (c: unknown, b: unknown, a: unknown) => Promise<void>) => {
      await audit(CLIENT, ROW, after);
      return { before: ROW, after, changed: true };
    });
    const res = makeRes();
    await controller.update(makeReq({ month_from: '2026-12', month_to: '2026-12', comment: 'до проверки' }, { id: '7' }), res);
    expect(mocks.update).toHaveBeenCalledWith(7, { date_from: '2026-12-01', date_to: '2026-12-31', comment: 'до проверки' }, expect.any(Function));
    expect(res.payload).toEqual({ success: true, data: after });
    expect(mocks.log).toHaveBeenCalledWith(CLIENT, expect.anything(), 'u-1', 'PAYROLL_REMAINDER_BLOCK_UPDATED', expect.objectContaining({
      details: { from: expect.objectContaining({ date_to: null }), to: expect.objectContaining({ date_to: '2026-12-31' }) },
    }));

    mocks.get.mockResolvedValueOnce(null);
    const missing = makeRes();
    await controller.update(makeReq({ month_from: '2026-12', comment: 'x' }, { id: '8' }), missing);
    expect(missing.statusCode).toBe(404);

    mocks.remove.mockImplementation(async (_id: number, audit: (c: unknown, row: unknown) => Promise<void>) => {
      await audit(CLIENT, ROW);
      return ROW;
    });
    const removed = makeRes();
    await controller.remove(makeReq({}, { id: '7' }), removed);
    expect(removed.payload).toEqual({ success: true, data: ROW });
    expect(mocks.log).toHaveBeenCalledWith(CLIENT, expect.anything(), 'u-1', 'PAYROLL_REMAINDER_BLOCK_DELETED', expect.anything());
    mocks.remove.mockResolvedValueOnce(null);
    const gone = makeRes();
    await controller.remove(makeReq({}, { id: '7' }), gone);
    expect(gone.statusCode).toBe(404);
  });

  it('месяц из «Расчётов»: заблокированные и пропущенные, аудит — месяц, причина, кого заблокировали', async () => {
    mocks.month.mockImplementation(async (_m: string, _ids: number[], _c: string, _actor: string, audit: (c: unknown, ids: number[]) => Promise<void>) => {
      await audit(CLIENT, [11]);
      return { blocked: [11], skipped: [12] };
    });
    const res = makeRes();
    await controller.blockMonth(makeReq({ month: '2026-12', employee_ids: [11, 12], comment: ' до проверки' }), res);
    expect(mocks.month).toHaveBeenCalledWith('2026-12', [11, 12], 'до проверки', 'u-1', expect.any(Function));
    expect(res.payload).toEqual({ success: true, data: { blocked: [11], skipped: [12] } });
    expect(mocks.log).toHaveBeenCalledWith(CLIENT, expect.anything(), 'u-1', 'PAYROLL_REMAINDER_BLOCK_ADDED', expect.objectContaining({
      entityId: '2026-12', details: { month: '2026-12', comment: 'до проверки', employee_ids: [11] },
    }));
    const empty = makeRes();
    await controller.blockMonth(makeReq({ month: '2026-12', employee_ids: [], comment: 'x' }), empty);
    expect(empty.statusCode).toBe(400);
  });

  it('ошибка БД — 500 без подробностей', async () => {
    mocks.month.mockRejectedValue(new Error('relation "payroll_remainder_blocks" does not exist'));
    const res = makeRes();
    await controller.blockMonth(makeReq({ month: '2026-12', employee_ids: [11], comment: 'x' }), res);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.payload)).not.toContain('relation');
  });
});
