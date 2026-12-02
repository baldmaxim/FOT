import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * Ведомости выплаты из 1С: журнал «Ведомости 1С» (миграция 379) и его правка (388) — только весь штат «Зарплаты», правка —
 * ещё и правка «Расчётов». Права настоящие (resolveEffectivePageAccess, canEditPayouts1c), сервис правки — заглушка:
 * ✎ (capability) и API решаются одной функцией. Загрузки файлом («Загрузить из 1С») больше нет — 404. «Добавить» и
 * «Удалить» добавленного (389) — те же права.
 */

const h = vi.hoisted(() => ({
  listedUserIds: new Set<string>(),
  scope: 'all' as string[] | 'all',
  edits: [] as Array<{ documentId: number; lineNo?: number; expectedRevision: number; employeeId?: number; op?: string }>,
}));

vi.mock('../config/postgres.js', () => ({
  queryOne: vi.fn().mockResolvedValue({ token_version: 0 }),
  query: vi.fn(async (sql: string, params: unknown[] = []) => (
    String(sql).includes('FROM payroll_section_access') && h.listedUserIds.has(String(params[0]))
      ? [{ user_id: params[0] }]
      : []
  )),
  execute: vi.fn().mockResolvedValue(0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
  pool: vi.fn(),
}));
vi.mock('../services/roles-cache.service.js', () => ({
  getRoleByCode: vi.fn(async (code: string) => ({
    id: `role-${code}`, code, is_admin: code === 'admin', admin_access: code !== 'office', manager_auto_access: true, is_active: true,
  })),
  getRoleById: vi.fn(async () => null),
  invalidateRolesCache: vi.fn(),
}));
vi.mock('../services/data-scope.service.js', () => ({
  resolveAccessibleDepartmentIds: vi.fn(async () => h.scope),
  hasAllDepartmentsScope: vi.fn(async () => false),
  hasDeputyAssignment: vi.fn(async () => false),
  canAccessEmployeeInScope: vi.fn(async () => true),
  canEditEmployeeInScope: vi.fn(async () => true),
  resolveEditableEmployeeIds: vi.fn(async () => []),
}));
vi.mock('../services/hiring-access.service.js', () => ({
  hasHiringAutoAccess: vi.fn(async () => false),
  isHiringRequesterRole: vi.fn(() => false),
}));
vi.mock('../services/object-kpi-roles-cache.service.js', () => ({ isEconomicsHead: vi.fn(async () => false) }));
vi.mock('../services/payroll/payroll-1c-payouts.edit.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-1c-payouts.edit.js')>()),
  editPayoutHeader: vi.fn(async (input: { documentId: number; expectedRevision: number }) => {
    h.edits.push({ documentId: input.documentId, expectedRevision: input.expectedRevision });
    return { action: 'unchanged', revision: input.expectedRevision, changes: [], warnings: [] };
  }),
  editPayoutLine: vi.fn(async (input: { documentId: number; lineNo: number; expectedRevision: number }) => {
    h.edits.push({ documentId: input.documentId, lineNo: input.lineNo, expectedRevision: input.expectedRevision });
    return { action: 'unchanged', revision: input.expectedRevision, changes: [], warnings: [] };
  }),
  addPayoutLine: vi.fn(async (input: { documentId: number; expectedRevision: number; employeeId: number }) => {
    h.edits.push({ op: 'add', documentId: input.documentId, expectedRevision: input.expectedRevision, employeeId: input.employeeId });
    return { action: 'edited', revision: input.expectedRevision + 1, changes: ['добавлен сотрудник'], warnings: [], line_no: 9 };
  }),
  deletePayoutLine: vi.fn(async (input: { documentId: number; lineNo: number; expectedRevision: number }) => {
    h.edits.push({ op: 'delete', documentId: input.documentId, lineNo: input.lineNo, expectedRevision: input.expectedRevision });
    return { action: 'edited', revision: input.expectedRevision + 1, changes: ['удалён добавленный сотрудник'], warnings: [] };
  }),
}));

const app = express();
app.use(express.json());
app.use('/api/payroll', (await import('../routes/payroll.routes.js')).default);
const { invalidateRolePageAccessCache } = await import('../services/access-control.service.js');

const tokenFor = (userId: string, roleCode: string): string => jwt.sign(
  {
    sub: userId,
    email: `${userId}@example.com`,
    system_role_id: 'role-uuid',
    role_code: roleCode,
    is_admin: roleCode === 'admin',
    employee_variant: 'office',
    employee_id: 577,
    department_id: null,
    is_approved: true,
    two_factor_enabled: false,
    two_factor_verified: true,
  },
  process.env.JWT_SECRET!,
  { expiresIn: '1h' },
);

const capability = (userId: string, role: string) => request(app)
  .get('/api/payroll/1c-payouts/capability').set('Authorization', `Bearer ${tokenFor(userId, role)}`);
const journal = (userId: string, role: string) => request(app)
  .get('/api/payroll/1c-payouts/documents?months=2026-11').set('Authorization', `Bearer ${tokenFor(userId, role)}`);
const HEADER = {
  expected_revision: 3, doc_date: '2026-11-20', doc_number: '0000-003001', organization_inn: '7736255508',
  period_month: '2026-11', payment_method: 'Аванс', comment: null,
};
const LINE = { expected_revision: 3, full_name_1c: 'Иванов Иван', employee_id: 1, month: '2026-11', amount: '1000.50', basis: null };
const editHeader = (userId: string, role: string, body: object = HEADER) => request(app)
  .patch('/api/payroll/1c-payouts/documents/7').set('Authorization', `Bearer ${tokenFor(userId, role)}`).send(body);
const editLine = (userId: string, role: string, body: object = LINE) => request(app)
  .patch('/api/payroll/1c-payouts/documents/7/lines/2').set('Authorization', `Bearer ${tokenFor(userId, role)}`).send(body);
const addLine = (userId: string, role: string, body: object = { expected_revision: 3, employee_id: 5 }) => request(app)
  .post('/api/payroll/1c-payouts/documents/7/lines').set('Authorization', `Bearer ${tokenFor(userId, role)}`).send(body);
const deleteLine = (userId: string, role: string, query = '?expected_revision=4') => request(app)
  .delete(`/api/payroll/1c-payouts/documents/7/lines/9${query}`).set('Authorization', `Bearer ${tokenFor(userId, role)}`);

beforeEach(() => {
  h.listedUserIds.clear();
  h.scope = 'all';
  h.edits.length = 0;
  invalidateRolePageAccessCache();
});

describe('ведомости выплаты из 1С: права журнала и правки', () => {
  it('не из списка «Зарплаты» — 403 и на capability, и на журнал, и на правку', async () => {
    expect((await capability('outside', 'office')).status).toBe(403);
    expect((await journal('outside', 'office')).status).toBe(403);
    expect((await editHeader('outside', 'office')).status).toBe(403);
    expect((await editLine('outside', 'office')).status).toBe(403);
    expect((await addLine('outside', 'office')).status).toBe(403);
    expect((await deleteLine('outside', 'office')).status).toBe(403);
    expect(h.edits).toEqual([]);
  });

  it('из списка с частичным охватом (админ компании) — ни журнала, ни ✎: журнал и правка 403', async () => {
    h.listedUserIds.add('company-admin');
    h.scope = ['dep-1'];
    const cap = await capability('company-admin', 'admin');
    expect(cap.status).toBe(200);
    expect(cap.body.data).toEqual({ can_edit: false, can_view_journal: false });
    expect((await journal('company-admin', 'admin')).status).toBe(403);
    expect((await editHeader('company-admin', 'admin')).status).toBe(403);
    expect((await editLine('company-admin', 'admin')).status).toBe(403);
    expect((await addLine('company-admin', 'admin')).status).toBe(403);
    expect((await deleteLine('company-admin', 'admin')).status).toBe(403);
    expect(h.edits).toEqual([]);
  });

  it('из списка со всем штатом — журнал и ✎; правка проверяет ввод; загрузки файлом нет', async () => {
    h.listedUserIds.add('buh');
    const cap = await capability('buh', 'office');
    expect(cap.body.data).toEqual({ can_edit: true, can_view_journal: true });
    const docs = await journal('buh', 'office');
    expect(docs.status).toBe(200);
    expect(docs.body.data).toEqual([]);

    expect((await editHeader('buh', 'office')).status).toBe(200);
    expect((await editLine('buh', 'office')).status).toBe(200);
    expect(h.edits).toEqual([{ documentId: 7, expectedRevision: 3 }, { documentId: 7, lineNo: 2, expectedRevision: 3 }]);

    const bad = async (response: Promise<request.Response>) => {
      const res = await response;
      return [res.status, res.body.error];
    };
    expect(await bad(editLine('buh', 'office', { ...LINE, amount: '10.555' })))
      .toEqual([400, 'Сумма — число, не больше двух знаков после запятой']);
    expect(await bad(editLine('buh', 'office', { ...LINE, full_name_1c: '  ' }))).toEqual([400, 'Заполните «ФИО в 1С»']);
    expect(await bad(editHeader('buh', 'office', { ...HEADER, doc_date: '2026-02-30' }))).toEqual([400, 'Такой даты нет']);
    expect(await bad(editHeader('buh', 'office', { ...HEADER, organization_inn: '1234567890' }))).toEqual([400, 'Выберите организацию']);
    expect(await bad(editHeader('buh', 'office', { ...HEADER, expected_revision: undefined }))).toEqual([400, 'Required']);
    expect(await bad(addLine('buh', 'office', { expected_revision: 3 }))).toEqual([400, 'Выберите сотрудника']);
    expect(await bad(deleteLine('buh', 'office', ''))).toEqual([400, 'Нет ревизии ведомости']);
    expect(h.edits).toHaveLength(2);

    // «Добавить» и «Удалить» добавленного (389).
    const added = await addLine('buh', 'office');
    expect([added.status, added.body.data]).toEqual([200, { action: 'edited', revision: 4, changes: ['добавлен сотрудник'], warnings: [], line_no: 9 }]);
    expect((await deleteLine('buh', 'office')).status).toBe(200);
    expect(h.edits.slice(2)).toEqual([
      { op: 'add', documentId: 7, expectedRevision: 3, employeeId: 5 }, { op: 'delete', documentId: 7, lineNo: 9, expectedRevision: 4 },
    ]);

    expect((await request(app).post('/api/payroll/1c-payouts/preview')
      .set('Authorization', `Bearer ${tokenFor('buh', 'office')}`)).status).toBe(404);
  });
});
