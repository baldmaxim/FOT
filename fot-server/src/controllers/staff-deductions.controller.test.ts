import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const svc = vi.hoisted(() => ({
  listDeductions: vi.fn(),
  getDeduction: vi.fn(),
  addDeduction: vi.fn(),
  updateDeduction: vi.fn(),
  deleteDeduction: vi.fn(),
}));
vi.mock('../services/staff-deductions.service.js', () => svc);

const employees = vi.hoisted(() => ({ searchCandidates: vi.fn(), getEmployeeState: vi.fn() }));
vi.mock('../services/dormitory-stays.service.js', () => employees);

const kinds = vi.hoisted(() => ({
  addDeductionKindWithDefault: vi.fn(),
  updateDeductionKind: vi.fn(),
  deleteDeductionKind: vi.fn(),
}));
vi.mock('../services/payroll/payroll-deduction-kinds.service.js', () => kinds);

const scope = vi.hoisted(() => ({
  canWriteEmployeeInScope: vi.fn(),
  canSeeEmployeeInStaffList: vi.fn(),
  resolveStaffRosterEmployeeIds: vi.fn(),
}));
vi.mock('../services/data-scope.service.js', () => ({ canWriteEmployeeInScope: scope.canWriteEmployeeInScope }));
vi.mock('../services/employee-scope-filter.service.js', () => ({
  canSeeEmployeeInStaffList: scope.canSeeEmployeeInStaffList,
  resolveStaffRosterEmployeeIds: scope.resolveStaffRosterEmployeeIds,
}));

const audit = vi.hoisted(() => ({
  logFromRequest: vi.fn(async (..._args: unknown[]) => undefined),
  logFromRequestWithClient: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

// Кто удаляет (миграция 402): имя-снимок из профиля.
const auditContext = vi.hoisted(() => ({ loadUserFullName: vi.fn() }));
vi.mock('../services/audit-context.helpers.js', () => auditContext);

const grant = vi.hoisted(() => ({ getRequestStaffTabGrant: vi.fn() }));
vi.mock('../services/staff-tab-access.service.js', () => grant);

// Зарплата месяца из 1С (миграция 383: месяц, загруженный из 1С, удержанию не выбрать) — по умолчанию не загружена.
const paid = vi.hoisted(() => ({ getPaidAmounts: vi.fn() }));
vi.mock('../services/payroll/payroll-paid.service.js', () => paid);

// Файлы (миграция 403): ссылка — по охвату списка кадров.
const files = vi.hoisted(() => ({ getDeductionFile: vi.fn() }));
vi.mock('../services/payroll/payroll-deduction-files.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-deduction-files.js')>()),
  ...files,
}));
const r2 = vi.hoisted(() => ({ isEnabledAsync: vi.fn(), generateDownloadUrl: vi.fn() }));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2 }));

import { staffDeductionsController as c } from './staff-deductions.controller.js';
import { dismissedSearchFrom } from './staff-deduction-input.js';
import { moscowTodayIso } from '../utils/date.utils.js';

/** Поля нарушения (миграция 383), которых старый клиент не шлёт. */
const NO_VIOLATION = { violation_object_id: null, violation_place: null, violation_date: null };

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const makeReq = (over: Partial<AuthenticatedRequest> = {}): AuthenticatedRequest => ({
  user: { id: 'user-1' }, params: {}, query: {}, body: {}, ...over,
} as unknown as AuthenticatedRequest);

const DEDUCTION = {
  id: 7,
  employee_id: 42,
  full_name: 'Каримов Акмал',
  department: 'бр.Менгбоев Г.И.',
  position: 'Монтажник',
  kind_id: 3,
  kind_name: 'Штраф за мусор',
  subkind_id: null,
  subkind_name: null,
  month: '2026-10',
  amount: '5000.00',
  comment: null,
  files: [],
};

const ACTIVE = { id: 42, employment_status: 'active', is_archived: false, is_contractor: false, dismissal_date: null };
/** Уволен 23.10.2026: удержание — не позже октября 2026. */
const DISMISSED = { id: 42, employment_status: 'fired', is_archived: false, is_contractor: false, dismissal_date: '2026-10-23' };
/** Поиск: уволенные — с 1-го числа самого раннего месяца выбора (11 месяцев назад по МСК). */
const SEARCH_OPTIONS = { dismissedFrom: dismissedSearchFrom(moscowTodayIso()) };

/** Удаление пометкой (миграция 402): сервис вызывает аудит в своей транзакции. */
const DELETED = { ...DEDUCTION, deleted_at: '2026-12-10T08:00:00.000000Z', deleted_by_name: 'Иванова А.П.' };
const deleteVia = async (_id: number, _deleter: unknown, onDeleted?: (client: unknown, row: unknown) => Promise<void>) => {
  await onDeleted?.({}, DELETED);
  return { deduction: DELETED, already: false };
};

/** Добавление (403): аудит — в транзакции сервиса. */
const addVia = (row: unknown) => async (
  _employeeId: number, _input: unknown, ...rest: unknown[]
) => {
  const options = rest.find(arg => typeof arg === 'object' && arg !== null && 'audit' in arg) as
    { audit?: (client: unknown, row: unknown) => Promise<void> } | undefined;
  await options?.audit?.({}, row);
  return row;
};
/** Правка (403): аудит в транзакции, если что-то изменилось (поля сравниваются целиком). */
const updateVia = (before: unknown, after: unknown) => async (_id: number, _input: unknown, ...rest: unknown[]) => {
  const options = rest.find(arg => typeof arg === 'object' && arg !== null && 'audit' in arg) as
    { audit?: (...args: unknown[]) => Promise<void> } | undefined;
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (changed) await options?.audit?.({}, before, after, { added: [], removed: [] });
  return { before, after, changed, removedKeys: [] };
};

beforeEach(() => {
  vi.resetAllMocks();
  paid.getPaidAmounts.mockResolvedValue([]);
  auditContext.loadUserFullName.mockResolvedValue('Иванова А.П.');
});

describe('список и поиск', () => {
  it('охват списка кадров; «все» — без ограничения', async () => {
    svc.listDeductions.mockResolvedValue([DEDUCTION]);
    scope.resolveStaffRosterEmployeeIds.mockResolvedValueOnce(new Set([42, 43]));
    const res = makeRes();
    await c.list(makeReq(), res);
    expect(res.body.data).toEqual([DEDUCTION]);
    expect(svc.listDeductions).toHaveBeenLastCalledWith({ employeeIds: [42, 43], includeDeleted: false });

    scope.resolveStaffRosterEmployeeIds.mockResolvedValueOnce('all');
    await c.list(makeReq(), makeRes());
    expect(svc.listDeductions).toHaveBeenLastCalledWith({ employeeIds: null, includeDeleted: false });
  });

  it('поиск — от 2 символов, в охвате списка кадров, с уволенными за месяцы выбора', async () => {
    const short = makeRes();
    await c.searchEmployees(makeReq({ query: { q: ' к ' } }), short);
    expect(short.body.data).toEqual([]);
    expect(employees.searchCandidates).not.toHaveBeenCalled();

    scope.resolveStaffRosterEmployeeIds.mockResolvedValue(new Set([42]));
    employees.searchCandidates.mockResolvedValue([{ id: 42, full_name: 'Каримов Акмал', department: null, position: null }]);
    const res = makeRes();
    await c.searchEmployees(makeReq({ query: { q: 'Кар' } }), res);
    expect(employees.searchCandidates).toHaveBeenCalledWith('Кар', [42], SEARCH_OPTIONS);
    expect(res.body.data).toHaveLength(1);
  });
});

describe('добавление', () => {
  const body = { employee_id: 42, kind_id: 3, month: '2026-10', amount: 5000 };

  it('работающий в охвате — добавлен, запись в аудит', async () => {
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    scope.canWriteEmployeeInScope.mockResolvedValue(true);
    svc.addDeduction.mockImplementation(addVia(DEDUCTION));
    const res = makeRes();

    await c.add(makeReq({ body }), res);

    expect(res.statusCode).toBe(200);
    expect(svc.addDeduction).toHaveBeenCalledWith(42, { kind_id: 3, subkind_id: null, month: '2026-10', amount: 5000, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_ADDED',
      expect.objectContaining({
        entityType: 'staff_deductions',
        entityId: '7',
        details: expect.objectContaining({ employee_id: 42, kind_name: 'Штраф за мусор', month: '2026-10', amount: '5000.00' }),
      }),
    );
  });

  it('неверный месяц, сумма, вид, сотрудник — 400 без записи', async () => {
    const bodies = [
      { ...body, month: '2026-13' },
      { ...body, month: '2026-10-01' },
      { ...body, month: undefined },
      { ...body, amount: 0 },
      { ...body, amount: -1 },
      { ...body, amount: '5000' },
      { ...body, amount: 10_000_000_000 },
      { ...body, amount: 5000.005 },
      { ...body, kind_id: undefined },
      { ...body, kind_id: 1.5 },
      { ...body, subkind_id: '4' },
      { ...body, subkind_id: 0 },
      { ...body, employee_id: undefined },
      { ...body, employee_id: '42' },
    ];
    for (const bad of bodies) {
      const res = makeRes();
      await c.add(makeReq({ body: bad }), res);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(employees.getEmployeeState).not.toHaveBeenCalled();
    expect(svc.addDeduction).not.toHaveBeenCalled();
  });

  it('уволенного после месяца увольнения, без даты, архивного, подрядчика, несуществующего, чужого — не добавить', async () => {
    const cases: Array<[unknown, boolean, number]> = [
      [{ ...DISMISSED, dismissal_date: '2026-09-30' }, true, 400],
      [{ ...DISMISSED, dismissal_date: null }, true, 400],
      [{ ...DISMISSED, is_archived: true }, true, 400],
      [{ ...DISMISSED, is_contractor: true }, true, 400],
      [{ ...ACTIVE, is_archived: true }, true, 400],
      [{ ...ACTIVE, is_contractor: true }, true, 400],
      [null, true, 404],
      [ACTIVE, false, 403],
    ];
    for (const [state, canWrite, status] of cases) {
      employees.getEmployeeState.mockResolvedValue(state);
      scope.canWriteEmployeeInScope.mockResolvedValue(canWrite);
      const res = makeRes();
      await c.add(makeReq({ body }), res);
      expect(res.statusCode, JSON.stringify(state)).toBe(status);
    }
    expect(svc.addDeduction).not.toHaveBeenCalled();
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });

  it('уволенный 23.10: октябрь — можно (виден в списке кадров), ноябрь — 400 с датой; не виден — 403', async () => {
    employees.getEmployeeState.mockResolvedValue(DISMISSED);
    scope.canWriteEmployeeInScope.mockResolvedValue(false);
    scope.canSeeEmployeeInStaffList.mockResolvedValue(true);
    svc.addDeduction.mockImplementation(addVia(DEDUCTION));

    const october = makeRes();
    await c.add(makeReq({ body }), october);
    expect(october.statusCode).toBe(200);
    expect(svc.addDeduction).toHaveBeenCalledWith(42, { kind_id: 3, subkind_id: null, month: '2026-10', amount: 5000, ...NO_VIOLATION }, expect.anything());

    const november = makeRes();
    await c.add(makeReq({ body: { ...body, month: '2026-11' } }), november);
    expect(november.statusCode).toBe(400);
    expect(november.body.error).toBe('Уволен 23.10.2026 — удержание не позже октября 2026');

    scope.canSeeEmployeeInStaffList.mockResolvedValue(false);
    const hidden = makeRes();
    await c.add(makeReq({ body }), hidden);
    expect(hidden.statusCode).toBe(403);
    expect(svc.addDeduction).toHaveBeenCalledTimes(1);
  });

  it('вид или подвид удалили в соседнем окне (или подвид не этого вида) — 409 без аудита', async () => {
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    scope.canWriteEmployeeInScope.mockResolvedValue(true);
    for (const [missing, code] of [['kind_missing', 'KIND_MISSING'], ['subkind_missing', 'SUBKIND_MISSING']]) {
      svc.addDeduction.mockResolvedValueOnce(missing);
      const res = makeRes();
      await c.add(makeReq({ body: { ...body, subkind_id: 4 } }), res);
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe(code);
    }
    expect(svc.addDeduction).toHaveBeenLastCalledWith(42, { kind_id: 3, subkind_id: 4, month: '2026-10', amount: 5000, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });

  it('место и дата нарушения (миграция 383): доходят до сервиса; без них — 400; объект удалён — 409', async () => {
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    scope.canWriteEmployeeInScope.mockResolvedValue(true);
    const violation = {
      violation_object_id: '0b8e6c1e-4f53-4f0b-9a3c-2a1f7b9d8e10', violation_place: 'корпус 2', violation_date: '2026-10-20',
    };
    svc.addDeduction.mockImplementationOnce(addVia({ ...DEDUCTION, ...violation, violation_object_name: 'ЖК Сад 69' }));
    const added = makeRes();
    await c.add(makeReq({ body: { ...body, ...violation } }), added);
    expect(added.statusCode).toBe(200);
    expect(svc.addDeduction).toHaveBeenLastCalledWith(42, { kind_id: 3, subkind_id: null, month: '2026-10', amount: 5000, ...violation }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_ADDED',
      expect.objectContaining({ details: expect.objectContaining({ ...violation, violation_object_name: 'ЖК Сад 69' }) }),
    );

    svc.addDeduction.mockResolvedValueOnce('place_required');
    const noPlace = makeRes();
    await c.add(makeReq({ body }), noPlace);
    expect(noPlace.statusCode).toBe(400);
    expect(noPlace.body).toMatchObject({ error: 'Укажите место и дату нарушения', code: 'PLACE_REQUIRED' });

    svc.addDeduction.mockResolvedValueOnce('object_missing');
    const noObject = makeRes();
    await c.add(makeReq({ body: { ...body, ...violation } }), noObject);
    expect(noObject.statusCode).toBe(409);
    expect(noObject.body.code).toBe('OBJECT_MISSING');
    expect(audit.logFromRequestWithClient).toHaveBeenCalledTimes(1);
  });

  it('месяц, зарплата за который загружена из 1С, — 400 без записи; до приёма — 400 без записи', async () => {
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    scope.canWriteEmployeeInScope.mockResolvedValue(true);
    paid.getPaidAmounts.mockResolvedValueOnce([{ month: '2026-10', item: 'contract', amount: '60000.00' }]);
    const loaded = makeRes();
    await c.add(makeReq({ body }), loaded);
    expect(loaded.statusCode).toBe(400);
    expect(loaded.body.error).toBe('Зарплата за октябрь 2026 уже загружена из 1С — укажите текущий или следующий месяц');

    employees.getEmployeeState.mockResolvedValue({ ...ACTIVE, hire_date: '2026-11-05' });
    const beforeHire = makeRes();
    await c.add(makeReq({ body }), beforeHire);
    expect(beforeHire.statusCode).toBe(400);
    expect(beforeHire.body.error).toBe('Принят 05.11.2026 — удержание не раньше ноября 2026');
    expect(svc.addDeduction).not.toHaveBeenCalled();
  });
});

describe('правка', () => {
  const body = { kind_id: 3, subkind_id: null, month: '2026-11', amount: 3000 };
  const after = { ...DEDUCTION, month: '2026-11', amount: '3000.00' };

  it('было и стало в аудите; без изменений — аудита нет', async () => {
    svc.getDeduction.mockResolvedValue(DEDUCTION);
    scope.canWriteEmployeeInScope.mockResolvedValue(true);
    svc.updateDeduction.mockImplementationOnce(updateVia(DEDUCTION, after));
    const res = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual(after);
    expect(svc.updateDeduction).toHaveBeenCalledWith(7, { ...body, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_UPDATED',
      expect.objectContaining({
        details: { from: expect.objectContaining({ month: '2026-10' }), to: expect.objectContaining({ month: '2026-11', amount: '3000.00' }) },
      }),
    );

    svc.updateDeduction.mockImplementationOnce(updateVia(after, after));
    await c.update(makeReq({ params: { id: '7' }, body }), makeRes());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledTimes(1);

    // Сменился только подвид — тоже правка.
    const withSubkind = { ...after, subkind_id: 4, subkind_name: 'Курение' };
    svc.updateDeduction.mockImplementationOnce(updateVia(after, withSubkind));
    await c.update(makeReq({ params: { id: '7' }, body: { ...body, subkind_id: 4 } }), makeRes());
    expect(svc.updateDeduction).toHaveBeenLastCalledWith(7, { ...body, subkind_id: 4, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledTimes(2);
    expect(audit.logFromRequestWithClient).toHaveBeenLastCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_UPDATED',
      expect.objectContaining({ details: expect.objectContaining({ to: expect.objectContaining({ subkind_name: 'Курение' }) }) }),
    );
  });

  it('уволенный: виден в списке кадров — можно; не виден — 403; работающий вне охвата — 403', async () => {
    svc.getDeduction.mockResolvedValue(DEDUCTION);
    scope.canWriteEmployeeInScope.mockResolvedValue(false);
    svc.updateDeduction.mockImplementation(updateVia(DEDUCTION, after));

    employees.getEmployeeState.mockResolvedValue({ ...DISMISSED, dismissal_date: '2026-11-05' });
    scope.canSeeEmployeeInStaffList.mockResolvedValueOnce(true);
    const visible = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body }), visible);
    expect(visible.statusCode).toBe(200);

    scope.canSeeEmployeeInStaffList.mockResolvedValueOnce(false);
    const hidden = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body }), hidden);
    expect(hidden.statusCode).toBe(403);

    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    scope.canSeeEmployeeInStaffList.mockResolvedValue(true);
    const foreign = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body }), foreign);
    expect(foreign.statusCode).toBe(403);
    expect(svc.updateDeduction).toHaveBeenCalledTimes(1);
  });

  it('строка уволенного после месяца увольнения: сумма и вид правятся, месяц — только не позже увольнения', async () => {
    // Загрузка 1С: сентябрьская строка у уволенного в июне.
    const historic = { ...DEDUCTION, month: '2026-09' };
    svc.getDeduction.mockResolvedValue(historic);
    scope.canWriteEmployeeInScope.mockResolvedValue(false);
    scope.canSeeEmployeeInStaffList.mockResolvedValue(true);
    employees.getEmployeeState.mockResolvedValue({ ...DISMISSED, dismissal_date: '2026-06-15' });
    svc.updateDeduction.mockImplementation(updateVia(historic, historic));

    const sameMonth = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { kind_id: 3, month: '2026-09', amount: 1000 } }), sameMonth);
    expect(sameMonth.statusCode).toBe(200);

    const later = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { kind_id: 3, month: '2026-08', amount: 1000 } }), later);
    expect(later.statusCode).toBe(400);
    expect(later.body.error).toBe('Уволен 15.06.2026 — удержание не позже июня 2026');

    const dismissalMonth = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { kind_id: 3, month: '2026-06', amount: 1000 } }), dismissalMonth);
    expect(dismissalMonth.statusCode).toBe(200);
    expect(svc.updateDeduction).toHaveBeenCalledTimes(2);
  });

  it('нет записи / кривой id — 404; вида нет — 409; нулевая сумма — 400', async () => {
    svc.getDeduction.mockResolvedValueOnce(null);
    const missing = makeRes();
    await c.update(makeReq({ params: { id: '99' }, body }), missing);
    expect(missing.statusCode).toBe(404);

    const badId = makeRes();
    await c.update(makeReq({ params: { id: 'x' }, body }), badId);
    expect(badId.statusCode).toBe(404);

    svc.getDeduction.mockResolvedValueOnce(DEDUCTION);
    scope.canWriteEmployeeInScope.mockResolvedValueOnce(true);
    svc.updateDeduction.mockResolvedValueOnce('kind_missing');
    const kindMissing = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body }), kindMissing);
    expect(kindMissing.statusCode).toBe(409);

    const zero = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { ...body, amount: 0 } }), zero);
    expect(zero.statusCode).toBe(400);
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });
});

describe('удаление', () => {
  it('в охвате — пометка «удалено» и аудит в транзакции; чужое — 403; нет — 404', async () => {
    svc.getDeduction.mockResolvedValue(DEDUCTION);
    scope.canWriteEmployeeInScope.mockResolvedValueOnce(true);
    svc.deleteDeduction.mockImplementationOnce(deleteVia);
    const res = makeRes();
    await c.remove(makeReq({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ deleted_at: DELETED.deleted_at, deleted_by_name: 'Иванова А.П.' });
    expect(svc.deleteDeduction).toHaveBeenCalledWith(7, { userId: 'user-1', name: 'Иванова А.П.' }, expect.any(Function));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_DELETED', expect.objectContaining({ entityId: '7' }),
    );
    expect(audit.logFromRequest).not.toHaveBeenCalled();

    scope.canWriteEmployeeInScope.mockResolvedValueOnce(false);
    employees.getEmployeeState.mockResolvedValueOnce(ACTIVE);
    const foreign = makeRes();
    await c.remove(makeReq({ params: { id: '7' } }), foreign);
    expect(foreign.statusCode).toBe(403);

    svc.getDeduction.mockResolvedValueOnce(null);
    const missing = makeRes();
    await c.remove(makeReq({ params: { id: '8' } }), missing);
    expect(missing.statusCode).toBe(404);
    expect(svc.deleteDeduction).toHaveBeenCalledTimes(1);
  });

  it('повтор удаления — 200 с прежними датой и автором, аудит второй раз не пишется', async () => {
    svc.getDeduction.mockResolvedValue(DELETED);
    scope.canWriteEmployeeInScope.mockResolvedValueOnce(true);
    svc.deleteDeduction.mockResolvedValueOnce({ deduction: DELETED, already: true });
    const res = makeRes();
    await c.remove(makeReq({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ deleted_at: DELETED.deleted_at, deleted_by_name: 'Иванова А.П.' });
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });

  it('правка удалённого — 409 DOCUMENT_DELETED, сервис не вызывается', async () => {
    svc.getDeduction.mockResolvedValue(DELETED);
    scope.canWriteEmployeeInScope.mockResolvedValueOnce(true);
    const res = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { kind_id: 3, month: '2026-10', amount: 6000 } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'DOCUMENT_DELETED' });
    expect(svc.updateDeduction).not.toHaveBeenCalled();
  });

  it('список: ?include_deleted=1 — с удалёнными (реестр), без флага — только действующие', async () => {
    svc.listDeductions.mockResolvedValue([]);
    scope.resolveStaffRosterEmployeeIds.mockResolvedValue(new Set([42, 43]));
    await c.list(makeReq({ query: { include_deleted: '1' } }), makeRes());
    expect(svc.listDeductions).toHaveBeenLastCalledWith({ employeeIds: [42, 43], includeDeleted: true });
  });
});

describe('виды удержаний', () => {
  const KIND = { id: 3, name: 'Штраф за мусор', default_amount: '5000.00' };

  it('добавить: сумма по умолчанию необязательна; занято — 409; пустое название, 0 — 400', async () => {
    kinds.addDeductionKindWithDefault.mockResolvedValueOnce(KIND);
    const res = makeRes();
    await c.addKind(makeReq({ body: { name: '  Штраф  за мусор ', default_amount: 5000 } }), res);
    expect(res.statusCode).toBe(200);
    expect(kinds.addDeductionKindWithDefault).toHaveBeenLastCalledWith('Штраф за мусор', 5000);
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_DEDUCTION_KIND_ADDED',
      expect.objectContaining({ details: { name: 'Штраф за мусор', default_amount: '5000.00' } }),
    );

    kinds.addDeductionKindWithDefault.mockResolvedValueOnce({ id: 4, name: 'ТМЦ', default_amount: null });
    await c.addKind(makeReq({ body: { name: 'ТМЦ' } }), makeRes());
    expect(kinds.addDeductionKindWithDefault).toHaveBeenLastCalledWith('ТМЦ', null);

    kinds.addDeductionKindWithDefault.mockResolvedValueOnce(null);
    const duplicate = makeRes();
    await c.addKind(makeReq({ body: { name: 'тмц', default_amount: null } }), duplicate);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.body.code).toBe('DUPLICATE_KIND');

    for (const bad of [
      { name: '   ' }, { name: 'Штраф', default_amount: 0 }, { name: 'Штраф', default_amount: '100' },
      { name: 'Штраф', default_amount: 100.005 },
    ]) {
      const res400 = makeRes();
      await c.addKind(makeReq({ body: bad }), res400);
      expect(res400.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(kinds.addDeductionKindWithDefault).toHaveBeenCalledTimes(3);
  });

  it('изменить: было → стало в аудите, без изменений — без аудита; нет — 404; занято — 409', async () => {
    const after = { ...KIND, default_amount: '3000.00' };
    kinds.updateDeductionKind.mockResolvedValueOnce({ before: KIND, after });
    const res = makeRes();
    await c.updateKind(makeReq({ params: { id: '3' }, body: { name: 'Штраф за мусор', default_amount: 3000 } }), res);
    expect(res.body.data).toEqual(after);
    expect(kinds.updateDeductionKind).toHaveBeenLastCalledWith(3, 'Штраф за мусор', 3000);
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_DEDUCTION_KIND_UPDATED',
      expect.objectContaining({
        details: { from: { name: 'Штраф за мусор', default_amount: '5000.00' }, to: { name: 'Штраф за мусор', default_amount: '3000.00' } },
      }),
    );

    kinds.updateDeductionKind.mockResolvedValueOnce({ before: after, after });
    await c.updateKind(makeReq({ params: { id: '3' }, body: { name: 'Штраф за мусор', default_amount: 3000 } }), makeRes());
    expect(audit.logFromRequest).toHaveBeenCalledTimes(1);

    kinds.updateDeductionKind.mockResolvedValueOnce(null);
    const missing = makeRes();
    await c.updateKind(makeReq({ params: { id: '99' }, body: { name: 'Х' } }), missing);
    expect(missing.statusCode).toBe(404);

    kinds.updateDeductionKind.mockResolvedValueOnce('duplicate');
    const duplicate = makeRes();
    await c.updateKind(makeReq({ params: { id: '3' }, body: { name: 'ТМЦ' } }), duplicate);
    expect(duplicate.statusCode).toBe(409);
  });

  it('удалить: свободный — удалён; назначен сотрудникам — 409 с их числом', async () => {
    kinds.deleteDeductionKind.mockResolvedValueOnce({ id: 3, name: 'Штраф за мусор' });
    const res = makeRes();
    await c.deleteKind(makeReq({ params: { id: '3' } }), res);
    expect(res.statusCode).toBe(200);
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_DEDUCTION_KIND_DELETED', expect.objectContaining({ details: { name: 'Штраф за мусор' } }),
    );

    kinds.deleteDeductionKind.mockResolvedValueOnce({ inUse: 2 });
    const used = makeRes();
    await c.deleteKind(makeReq({ params: { id: '3' } }), used);
    expect(used.statusCode).toBe(409);
    expect(used.body).toMatchObject({ code: 'KIND_IN_USE', employees: 2 });

    kinds.deleteDeductionKind.mockResolvedValueOnce(null);
    const missing = makeRes();
    await c.deleteKind(makeReq({ params: { id: '3' } }), missing);
    expect(missing.statusCode).toBe(404);
    expect(audit.logFromRequest).toHaveBeenCalledTimes(1);
  });
});

describe('галочка «Удержания» в назначениях (миграция 351) — вся организация', () => {
  const body = { employee_id: 42, kind_id: 3, month: '2026-10', amount: 5000 };
  const onlyTab = (tab: string) => async (_req: unknown, asked: string) => asked === tab;

  it('список и поиск без ограничения, охват роли не спрашивается', async () => {
    grant.getRequestStaffTabGrant.mockImplementation(onlyTab('deductions'));
    svc.listDeductions.mockResolvedValue([DEDUCTION]);
    await c.list(makeReq(), makeRes());
    expect(svc.listDeductions).toHaveBeenLastCalledWith({ employeeIds: null, includeDeleted: false });

    employees.searchCandidates.mockResolvedValue([]);
    await c.searchEmployees(makeReq({ query: { q: 'Кар' } }), makeRes());
    expect(employees.searchCandidates).toHaveBeenCalledWith('Кар', null, SEARCH_OPTIONS);
    expect(scope.resolveStaffRosterEmployeeIds).not.toHaveBeenCalled();
  });

  it('добавить и изменить сотрудника вне отделов человека — можно', async () => {
    grant.getRequestStaffTabGrant.mockImplementation(onlyTab('deductions'));
    scope.canWriteEmployeeInScope.mockResolvedValue(false);
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    svc.addDeduction.mockImplementation(addVia(DEDUCTION));
    const added = makeRes();
    await c.add(makeReq({ body }), added);
    expect(added.statusCode).toBe(200);

    svc.getDeduction.mockResolvedValue(DEDUCTION);
    svc.updateDeduction.mockImplementation(updateVia(DEDUCTION, { ...DEDUCTION, amount: '6000.00' }));
    const updated = makeRes();
    await c.update(makeReq({ params: { id: '7' }, body: { kind_id: 3, month: '2026-10', amount: 6000 } }), updated);
    expect(updated.statusCode).toBe(200);

    svc.deleteDeduction.mockImplementation(deleteVia);
    const removed = makeRes();
    await c.remove(makeReq({ params: { id: '7' } }), removed);
    expect(removed.statusCode).toBe(200);
  });

  it('уволенному после месяца увольнения нельзя и с галочкой; до — можно', async () => {
    grant.getRequestStaffTabGrant.mockImplementation(onlyTab('deductions'));
    employees.getEmployeeState.mockResolvedValue(DISMISSED);
    const after = makeRes();
    await c.add(makeReq({ body: { ...body, month: '2026-11' } }), after);
    expect(after.statusCode).toBe(400);
    expect(svc.addDeduction).not.toHaveBeenCalled();

    svc.addDeduction.mockResolvedValue(DEDUCTION);
    const october = makeRes();
    await c.add(makeReq({ body }), october);
    expect(october.statusCode).toBe(200);
  });

  it('галочка «Проживание» охват удержаний не расширяет', async () => {
    grant.getRequestStaffTabGrant.mockImplementation(onlyTab('dormitory'));
    scope.resolveStaffRosterEmployeeIds.mockResolvedValue(new Set([42]));
    svc.listDeductions.mockResolvedValue([]);
    await c.list(makeReq(), makeRes());
    expect(svc.listDeductions).toHaveBeenLastCalledWith({ employeeIds: [42], includeDeleted: false });

    scope.canWriteEmployeeInScope.mockResolvedValue(false);
    employees.getEmployeeState.mockResolvedValue(ACTIVE);
    const res = makeRes();
    await c.add(makeReq({ body }), res);
    expect(res.statusCode).toBe(403);
  });
});

describe('ссылка на файл удержания (403) — кто видит строку, тот открывает файл', () => {
  const urlReq = () => makeReq({ params: { id: '7', fileId: '3' }, query: { disposition: 'inline' } });

  beforeEach(() => {
    files.getDeductionFile.mockResolvedValue({ r2_key: 'payroll-deductions/a.pdf', file_name: 'акт.pdf', employee_id: 43 });
    r2.isEnabledAsync.mockResolvedValue(true);
    r2.generateDownloadUrl.mockResolvedValue('https://r2/a');
  });

  it('галочка «Удержания» (351) — вся организация; охват роли — только свой список (и уволенные в нём)', async () => {
    grant.getRequestStaffTabGrant.mockImplementation(async (_req: unknown, asked: string) => asked === 'deductions');
    const granted = makeRes();
    await c.fileUrl(urlReq(), granted);
    expect(granted.body).toEqual({ success: true, data: { url: 'https://r2/a' } });
    expect(files.getDeductionFile).toHaveBeenLastCalledWith('staff', 7, 3);
    expect(scope.resolveStaffRosterEmployeeIds).not.toHaveBeenCalled();

    grant.getRequestStaffTabGrant.mockResolvedValue(false);
    scope.resolveStaffRosterEmployeeIds.mockResolvedValueOnce(new Set([42]));
    const outside = makeRes();
    await c.fileUrl(urlReq(), outside);
    expect(outside.statusCode).toBe(404);
    expect(r2.generateDownloadUrl).toHaveBeenCalledTimes(1);

    // Тот же охват, что у списка: уволенный 43 в списке кадров — файл открывается.
    scope.resolveStaffRosterEmployeeIds.mockResolvedValueOnce(new Set([42, 43]));
    const inside = makeRes();
    await c.fileUrl(urlReq(), inside);
    expect(inside.statusCode).toBe(200);
    scope.resolveStaffRosterEmployeeIds.mockResolvedValueOnce('all');
    const all = makeRes();
    await c.fileUrl(urlReq(), all);
    expect(all.statusCode).toBe(200);
  });
});
