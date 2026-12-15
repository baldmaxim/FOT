import { beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import request from 'supertest';

import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Права взаиморасчётов (416) через HTTP: после выкатки ключ «Взаиморасчёты» (payroll_settlement_access) пуст —
 * ни одно действие не доходит до сервиса даже у правящего ведомости 1С; смотреть можно; карточка — только в охвате.
 */

const h = vi.hoisted(() => ({
  canEdit: true,
  canView: true,
  keyRow: null as { ok: boolean } | null,
  allowedIds: [] as number[],
}));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => h.keyRow),
  execute: vi.fn(async () => 0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

vi.mock('../services/payroll/payroll-1c-payouts.access.js', () => ({
  canEditPayouts1c: vi.fn(async () => h.canEdit),
  canViewPayouts1cJournal: vi.fn(async () => h.canView),
}));

vi.mock('./payroll-terms.controller.js', () => ({
  loadAllowedCalcEmployeeIds: vi.fn(async () => ({ ids: h.allowedIds })),
}));

const svc = vi.hoisted(() => ({
  allocatePayout: vi.fn(),
  reassignPosition: vi.fn(),
  reverseOperation: vi.fn(),
  setCarry: vi.fn(async () => ({ ok: true })),
  applyFixation: vi.fn(),
  previewFixation: vi.fn(),
  decideRecalcs: vi.fn(),
  runRecalcChecks: vi.fn(),
  getSettlementHistory: vi.fn(async () => ({ months: [] })),
  runInPayrollCalcSlot: vi.fn(),
}));

vi.mock('../services/payroll/payroll-settlement.adjust.js', () => ({
  allocatePayout: svc.allocatePayout,
  reassignPosition: svc.reassignPosition,
  reverseOperation: svc.reverseOperation,
  setCarry: svc.setCarry,
}));

vi.mock('../services/payroll/payroll-settlement.fix.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/payroll/payroll-settlement.fix.js')>(),
  applyFixation: svc.applyFixation,
  previewFixation: svc.previewFixation,
}));

vi.mock('../services/payroll/payroll-settlement.recalc.js', async importOriginal => ({
  ...await importOriginal<typeof import('../services/payroll/payroll-settlement.recalc.js')>(),
  decideRecalcs: svc.decideRecalcs,
  runRecalcChecks: svc.runRecalcChecks,
}));

vi.mock('../services/payroll/payroll-settlement.read.js', () => ({ getSettlementHistory: svc.getSettlementHistory }));
vi.mock('../services/payroll/payroll-calc-slot.js', () => ({ runInPayrollCalcSlot: svc.runInPayrollCalcSlot }));

const { payrollSettlementsController: c } = await import('./payroll-settlements.controller.js');

const USER = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';

/** Обработчик контроллера без authenticate: req.user ставит заглушка ниже. */
const route = (handler: (req: AuthenticatedRequest, res: Response) => Promise<void>): RequestHandler => (
  handler as unknown as RequestHandler
);

const app = express();
app.use(express.json());
app.use((req: Request, _res: Response, next: NextFunction) => {
  Object.assign(req, { user: { id: USER, position_type: 'admin' } });
  next();
});
app.get('/capability', route(c.capability));
app.get('/employee/:id', route(c.employeeHistory));
app.post('/checks/run', route(c.runChecks));
app.get('/fix/preview', route(c.fixPreview));
app.post('/fix', route(c.fix));
app.post('/recalcs/:decision', route(c.decide));
app.post('/allocate', route(c.allocate));
app.post('/reassign', route(c.reassign));
app.post('/carry', route(c.carry));
app.post('/reverse', route(c.reverse));

const ACTIONS: Array<{ name: string; send: () => request.Test }> = [
  { name: 'checks/run', send: () => request(app).post('/checks/run').send({}) },
  { name: 'fix/preview', send: () => request(app).get('/fix/preview?month=2026-11') },
  { name: 'fix', send: () => request(app).post('/fix').send({ month: '2026-11', operation_id: OP, items: [] }) },
  { name: 'recalcs/post', send: () => request(app).post('/recalcs/post').send({ operation_id: OP, items: [] }) },
  { name: 'recalcs/ack', send: () => request(app).post('/recalcs/ack').send({ operation_id: OP, items: [] }) },
  { name: 'recalcs/dismiss', send: () => request(app).post('/recalcs/dismiss').send({ operation_id: OP, items: [] }) },
  { name: 'allocate', send: () => request(app).post('/allocate').send({}) },
  { name: 'reassign', send: () => request(app).post('/reassign').send({}) },
  { name: 'carry', send: () => request(app).post('/carry').send({}) },
  { name: 'reverse', send: () => request(app).post('/reverse').send({}) },
];

const serviceCalls = (): number => Object.values(svc)
  .filter(fn => fn !== svc.getSettlementHistory)
  .reduce((sum, fn) => sum + fn.mock.calls.length, 0);

beforeEach(() => {
  h.canEdit = true;
  h.canView = true;
  h.keyRow = null;
  h.allowedIds = [];
  Object.values(svc).forEach(fn => fn.mockClear());
});

describe('взаиморасчёты: ключ после выкатки пуст', () => {
  it.each(ACTIONS)('$name — 403 и сервис не вызван, хотя ведомости 1С править можно', async ({ send }) => {
    const res = await send();
    expect(res.status).toBe(403);
    expect(serviceCalls()).toBe(0);
  });

  it('capability: смотреть можно, менять нельзя', async () => {
    const res = await request(app).get('/capability');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ can_view: true, can_edit: false, start_month: '2026-11' });
  });

  it('ключ есть, но правки ведомостей 1С нет — тоже 403', async () => {
    h.keyRow = { ok: true };
    h.canEdit = false;
    for (const action of ACTIONS) {
      expect((await action.send()).status).toBe(403);
    }
    expect(serviceCalls()).toBe(0);
  });

  it('ключ и правка ведомостей — действие доходит до сервиса', async () => {
    h.keyRow = { ok: true };
    const res = await request(app).post('/carry')
      .send({ employee_id: 5, ref_month: '2026-11', carry: false, operation_id: OP });
    expect(res.status).toBe(200);
    expect(svc.setCarry).toHaveBeenCalledTimes(1);
  });
});

describe('взаиморасчёты: карточка в охвате «Расчётов»', () => {
  it('сотрудник вне охвата — 403, история не читается', async () => {
    const res = await request(app).get('/employee/42');
    expect(res.status).toBe(403);
    expect(svc.getSettlementHistory).not.toHaveBeenCalled();
  });

  it('в охвате — история', async () => {
    h.allowedIds = [42];
    const res = await request(app).get('/employee/42');
    expect(res.status).toBe(200);
    expect(svc.getSettlementHistory).toHaveBeenCalledWith(42);
  });
});
