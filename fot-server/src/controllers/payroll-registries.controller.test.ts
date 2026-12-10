import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const registryScope = vi.hoisted(() => ({
  canWritePayrollRegistryEmployee: vi.fn(),
  resolvePayrollStaffScope: vi.fn(),
  isPayrollStaffEmployee: vi.fn(),
}));
vi.mock('../services/payroll/payroll-registry-scope.service.js', () => registryScope);

const payrollScope = vi.hoisted(() => ({ resolvePayrollEditPredicate: vi.fn() }));
vi.mock('../services/payroll/payroll-scope.service.js', () => payrollScope);
// Разовая доплата — свой охват с уволенными (миграция 396); правила — в payroll-one-time-scope.service.
const oneTimeScope = vi.hoisted(() => ({
  checkOneTimeWritable: vi.fn(),
  findFiredMonthViolations: vi.fn(),
  isOneTimeStaffEmployee: vi.fn(),
  resolveOneTimeEditPredicate: vi.fn(),
  searchOneTimeCandidates: vi.fn(),
}));
vi.mock('../services/payroll/payroll-one-time-scope.service.js', () => oneTimeScope);

const housing = vi.hoisted(() => ({ listHousingAllowances: vi.fn() }));
vi.mock('../services/payroll/payroll-housing.service.js', () => housing);

// «Доплата за месяц»: квартира с суммой из расчёта ФОТ.
const housingMonth = vi.hoisted(() => ({ listHousingMonthAmounts: vi.fn() }));
vi.mock('../services/payroll/payroll-housing-month.service.js', () => housingMonth);

// «Доплата за проживание» пишет квартиры «Проживания» (миграция 320).
const stays = vi.hoisted(() => ({
  getStay: vi.fn(), addStay: vi.fn(), updateStay: vi.fn(), deleteStay: vi.fn(), getEmployeeState: vi.fn(),
}));
vi.mock('../services/dormitory-stays.service.js', () => stays);

// Зарплата месяца из 1С (миграция 383: месяц, загруженный из 1С, удержанию не выбрать) — по умолчанию не загружена.
const paid = vi.hoisted(() => ({ getPaidAmounts: vi.fn() }));
vi.mock('../services/payroll/payroll-paid.service.js', () => paid);

const supplements = vi.hoisted(() => ({
  listSupplements: vi.fn(),
  savePlannedSupplement: vi.fn(),
  getPlannedPeriodEmployeeId: vi.fn(),
  rewritePlannedPeriod: vi.fn(),
  getOneTimeSupplement: vi.fn(),
  addOneTimeSupplement: vi.fn(),
  updateOneTimeSupplement: vi.fn(),
  deleteOneTimeSupplement: vi.fn(),
  getOneTimeSupplementFile: vi.fn(),
  ONE_TIME_SUPPLEMENT_FILES_MAX: 10,
}));
vi.mock('../services/payroll/payroll-supplements.service.js', () => supplements);
// Файлы разовой доплаты — в payroll-one-time-supplements.controller.test.ts; здесь R2 не трогается.
vi.mock('../services/r2.service.js', () => ({ r2Service: {} }));

const stops = vi.hoisted(() => ({
  listCompensationStops: vi.fn(),
  getCompensationStop: vi.fn(),
  addCompensationStop: vi.fn(),
  updateCompensationStop: vi.fn(),
  deleteCompensationStop: vi.fn(),
}));
vi.mock('../services/payroll/payroll-compensation-stops.service.js', () => stops);

const overtimeStops = vi.hoisted(() => ({
  listOvertimeStops: vi.fn(),
  getOvertimeStop: vi.fn(),
  addOvertimeStop: vi.fn(),
  updateOvertimeStop: vi.fn(),
  deleteOvertimeStop: vi.fn(),
}));
vi.mock('../services/payroll/payroll-overtime-stops.service.js', () => overtimeStops);

const byDays = vi.hoisted(() => ({
  listSalaryByDays: vi.fn(),
  getSalaryByDays: vi.fn(),
  addSalaryByDays: vi.fn(),
  updateSalaryByDays: vi.fn(),
  deleteSalaryByDays: vi.fn(),
}));
vi.mock('../services/payroll/payroll-salary-by-days.service.js', () => byDays);
const liveCounter = vi.hoisted(() => ({ resetLiveCounterCache: vi.fn() }));
vi.mock('../services/payroll/payroll-live-counter.service.js', () => liveCounter);

// «Удержания» пишут удержания staff_deductions — те же записи, что во вкладке кадров (миграция 321).
const deductions = vi.hoisted(() => ({
  listPayrollDeductions: vi.fn(),
  getDeduction: vi.fn(),
  addDeduction: vi.fn(),
  updateDeduction: vi.fn(),
  deleteDeduction: vi.fn(),
}));
vi.mock('../services/staff-deductions.service.js', () => deductions);

const terms = vi.hoisted(() => ({ lockPayrollEmployee: vi.fn() }));
vi.mock('../services/payroll/payroll-terms.service.js', () => terms);

// Транзакция в тесте — вызов колбэка с фиктивным клиентом: запросы делает замоканный сервис.
vi.mock('../config/postgres.js', () => ({ withTransaction: vi.fn(async (fn: (client: unknown) => unknown) => fn({})) }));

const audit = vi.hoisted(() => ({
  logFromRequest: vi.fn(async (..._args: unknown[]) => undefined),
  logFromRequestWithClient: vi.fn(async (..._args: unknown[]) => undefined),
}));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

// Кто удаляет (миграция 402): имя-снимок из профиля.
const auditContext = vi.hoisted(() => ({ loadUserFullName: vi.fn(async () => 'Иванова А.П.') }));
vi.mock('../services/audit-context.helpers.js', () => auditContext);

import { DormitoryAllowanceConflictError } from '../services/payroll/payroll-dormitory-allowances.service.js';
import { payrollHousingController as housingC } from './payroll-housing.controller.js';
import { payrollSupplementsController as supplementsC } from './payroll-supplements.controller.js';
import { payrollCompensationStopsController as stopsC } from './payroll-compensation-stops.controller.js';
import { payrollOvertimeStopsController as overtimeStopsC } from './payroll-overtime-stops.controller.js';
import { payrollSalaryByDaysController as byDaysC } from './payroll-salary-by-days.controller.js';
import { payrollRegistryController as registryC } from './payroll-registry.controller.js';
import { payrollStaffDeductionsController as deductionsC } from './payroll-staff-deductions.controller.js';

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

const SCOPE = { contractorRootId: 'contractor-root', departmentIds: ['d-1'] };

beforeEach(() => {
  vi.resetAllMocks();
  paid.getPaidAmounts.mockResolvedValue([]);
  registryScope.resolvePayrollStaffScope.mockResolvedValue(SCOPE);
  payrollScope.resolvePayrollEditPredicate.mockResolvedValue((employeeId: number) => employeeId !== 99);
  oneTimeScope.checkOneTimeWritable.mockImplementation(async (_req: unknown, ids: number[]) => ({
    denied: [],
    allowed: new Map(ids.map(id => [id, { id, employment_status: 'active', department_id: 'd-1' }])),
  }));
  oneTimeScope.findFiredMonthViolations.mockResolvedValue([]);
  oneTimeScope.resolveOneTimeEditPredicate.mockResolvedValue(
    (employee: { id: number }) => employee.id !== 99,
  );
});

describe('списки', () => {
  it('охват «штата зарплаты» и can_edit по строке', async () => {
    housing.listHousingAllowances.mockResolvedValue([
      { employee_id: 42, full_name: 'Каримов Акмал', amount: '630.00' },
      { employee_id: 99, full_name: 'Сам Себе', amount: '700.00' },
    ]);
    const res = makeRes();
    await housingC.list(makeReq(), res);
    expect(housing.listHousingAllowances).toHaveBeenCalledWith(expect.objectContaining(SCOPE));
    expect(res.body.data.map((row: { can_edit: boolean }) => row.can_edit)).toEqual([true, false]);
  });

  it('«Удержания» и «Без проезда» — в том же охвате; у «Удержаний» can_edit по строке', async () => {
    deductions.listPayrollDeductions.mockResolvedValue([
      { id: 1, employee_id: 42, full_name: 'Каримов Акмал', kind_name: 'ТМЦ', month: '2026-10', amount: '500.00' },
      { id: 2, employee_id: 99, full_name: 'Сам Себе', kind_name: 'Штрафы', month: '2026-10', amount: '1500.00' },
    ]);
    stops.listCompensationStops.mockResolvedValue([]);
    const res = makeRes();
    await deductionsC.list(makeReq(), res);
    await stopsC.list(makeReq(), makeRes());
    expect(deductions.listPayrollDeductions).toHaveBeenCalledWith(expect.objectContaining(SCOPE));
    expect(stops.listCompensationStops).toHaveBeenCalledWith(SCOPE);
    expect(res.body.data.map((row: { can_edit: boolean }) => row.can_edit)).toEqual([true, false]);
  });
});

describe('месяцы в «Доплате за проживание» и «Удержаниях»', () => {
  const periodOf = (mock: { mock: { calls: unknown[][] } }) => (mock.mock.calls[0][0] as { period: unknown }).period;

  it('старый клиент без months — на сегодня (МСК), как до выбора месяца', async () => {
    housing.listHousingAllowances.mockResolvedValue([]);
    deductions.listPayrollDeductions.mockResolvedValue([]);
    await housingC.list(makeReq(), makeRes());
    await deductionsC.list(makeReq(), makeRes());
    expect(periodOf(housing.listHousingAllowances)).toEqual({ onDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(periodOf(deductions.listPayrollDeductions)).toEqual({ onDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });

  it('список месяцев — первые числа без повторов по возрастанию; all — весь период', async () => {
    housing.listHousingAllowances.mockResolvedValue([]);
    deductions.listPayrollDeductions.mockResolvedValue([]);
    await housingC.list(makeReq({ query: { months: '2026-10,2026-09,2026-10' } }), makeRes());
    await housingC.list(makeReq({ query: { months: 'all' } }), makeRes());
    await deductionsC.list(makeReq({ query: { months: '2026-10,2026-09' } }), makeRes());
    expect((housing.listHousingAllowances.mock.calls[0][0] as { period: unknown }).period)
      .toEqual({ monthStarts: ['2026-09-01', '2026-10-01'] });
    expect((housing.listHousingAllowances.mock.calls[1][0] as { period: unknown }).period).toEqual({ monthStarts: null });
    expect(periodOf(deductions.listPayrollDeductions)).toEqual({ monthStarts: ['2026-09-01', '2026-10-01'] });
  });

  it('неверный месяц — 400, список не читается', async () => {
    for (const months of ['2026-13', '', '2026-1', ['2026-09', '2026-10']]) {
      const res = makeRes();
      await deductionsC.list(makeReq({ query: { months } as never }), res);
      expect(res.statusCode, JSON.stringify(months)).toBe(400);
    }
    expect(deductions.listPayrollDeductions).not.toHaveBeenCalled();
  });
});

describe('«Доплата за месяц»: квартира с суммой за месяц', () => {
  const monthsFrom = (count: number) => Array.from(
    { length: count },
    (_, index) => new Date(Date.UTC(2024, 10 + index, 1)).toISOString().slice(0, 7),
  );

  it('без months и all — 400, расчёт не идёт', async () => {
    for (const query of [{}, { months: 'all' }, { months: '2026-13' }, { months: '' }]) {
      const res = makeRes();
      await housingC.monthAmounts(makeReq({ query: query as never }), res);
      expect(res.statusCode, JSON.stringify(query)).toBe(400);
    }
    expect(housingMonth.listHousingMonthAmounts).not.toHaveBeenCalled();
  });

  it('месяцы без повторов по возрастанию, охват «штата зарплаты», can_edit по строке', async () => {
    housingMonth.listHousingMonthAmounts.mockResolvedValue([
      { id: 7, employee_id: 42, full_name: 'Каримов Акмал', amount: '630.00', month: '2026-10', month_amount: '19530.00' },
      { id: 8, employee_id: 99, full_name: 'Сам Себе', amount: '630.00', month: '2026-10', month_amount: null },
    ]);
    const req = makeReq({ query: { months: '2026-10,2026-09,2026-10' } });
    const res = makeRes();
    await housingC.monthAmounts(req, res);
    expect(housingMonth.listHousingMonthAmounts).toHaveBeenCalledWith(SCOPE, ['2026-09', '2026-10'], req);
    expect(res.body.data.map((row: { month_amount: string | null; can_edit: boolean }) => [row.month_amount, row.can_edit]))
      .toEqual([['19530.00', true], [null, false]]);
  });

  it('все 37 месяцев пикера — 200 (не «Слишком много месяцев»); 38 — 400', async () => {
    housingMonth.listHousingMonthAmounts.mockResolvedValue([]);
    const all = makeRes();
    await housingC.monthAmounts(makeReq({ query: { months: monthsFrom(37).join(',') } }), all);
    expect(all.statusCode).toBe(200);
    expect((housingMonth.listHousingMonthAmounts.mock.calls[0][1] as string[])).toHaveLength(37);
    const tooMany = makeRes();
    await housingC.monthAmounts(makeReq({ query: { months: monthsFrom(38).join(',') } }), tooMany);
    expect(tooMany.statusCode).toBe(400);
  });

  it('ошибка расчёта — 500', async () => {
    housingMonth.listHousingMonthAmounts.mockRejectedValue(new Error('boom'));
    const res = makeRes();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await housingC.monthAmounts(makeReq({ query: { months: '2026-10' } }), res);
    spy.mockRestore();
    expect(res.statusCode).toBe(500);
  });
});

describe('«Удержания»: те же записи, что во вкладке кадров', () => {
  const ACTIVE = { employment_status: 'active', is_archived: false, is_contractor: false, dismissal_date: null };
  const DEDUCTION = {
    id: 7, employee_id: 42, full_name: 'Каримов Акмал', department: null, position: null,
    kind_id: 4, kind_name: 'Спецодежда', subkind_id: 9, subkind_name: 'Каска', month: '2026-10', amount: '800.00',
    comment: null, files: [],
  };
  const body = { employee_id: 42, kind_id: 4, subkind_id: 9, month: '2026-10', amount: 800 };
  /** Добавление (403): аудит — в транзакции сервиса. */
  const addVia = (row: unknown) => async (_employeeId: number, _input: unknown, options?: {
    audit?: (client: unknown, row: unknown) => Promise<void>;
  }) => {
    await options?.audit?.({}, row);
    return row;
  };
  /** Правка (403): аудит в транзакции, если что-то изменилось. */
  const updateVia = (before: unknown, after: unknown) => async (_id: number, _input: unknown, options?: {
    audit?: (...args: unknown[]) => Promise<void>;
  }) => {
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) await options?.audit?.({}, before, after, { added: [], removed: [] });
    return { before, after, changed, removedKeys: [] };
  };
  const add = async (over: Record<string, unknown> = {}) => {
    const res = makeRes();
    await deductionsC.add(makeReq({ body: { ...body, ...over } }), res);
    return res;
  };

  it('добавить: работающему из «штата зарплаты»; аудит удержания с source', async () => {
    stays.getEmployeeState.mockResolvedValue(ACTIVE);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    deductions.addDeduction.mockImplementation(addVia(DEDUCTION));
    const res = await add();
    expect(res.statusCode).toBe(200);
    expect(deductions.addDeduction).toHaveBeenCalledWith(42, { kind_id: 4, subkind_id: 9, month: '2026-10', amount: 800, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_ADDED',
      expect.objectContaining({
        entityId: '7',
        details: expect.objectContaining({ source: 'deduction_registry', subkind_id: 9, subkind_name: 'Каска' }),
      }),
    );
  });

  it('добавить без подвида — subkind_id null', async () => {
    stays.getEmployeeState.mockResolvedValue(ACTIVE);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    deductions.addDeduction.mockImplementation(addVia({ ...DEDUCTION, subkind_id: null, subkind_name: null }));
    const { subkind_id: _omitted, ...withoutSubkind } = body;
    const res = makeRes();
    await deductionsC.add(makeReq({ body: withoutSubkind }), res);
    expect(res.statusCode).toBe(200);
    expect(deductions.addDeduction).toHaveBeenCalledWith(42, { kind_id: 4, subkind_id: null, month: '2026-10', amount: 800, ...NO_VIOLATION }, expect.anything());
  });

  it('добавить: уволенному после месяца увольнения или без даты — 400, не «штат зарплаты» — 403, подвид чужого вида — 409', async () => {
    stays.getEmployeeState.mockResolvedValueOnce({ ...ACTIVE, employment_status: 'fired', dismissal_date: '2026-09-30' });
    const afterDismissal = await add();
    expect(afterDismissal.statusCode).toBe(400);
    expect(afterDismissal.body.error).toBe('Уволен 30.09.2026 — удержание не позже сентября 2026');
    stays.getEmployeeState.mockResolvedValueOnce({ ...ACTIVE, employment_status: 'fired', dismissal_date: null });
    expect((await add()).statusCode).toBe(400);

    stays.getEmployeeState.mockResolvedValue(ACTIVE);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValueOnce(false);
    expect((await add()).statusCode).toBe(403);
    expect(deductions.addDeduction).not.toHaveBeenCalled();

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    deductions.addDeduction.mockResolvedValue('subkind_missing');
    const missing = await add();
    expect(missing.statusCode).toBe(409);
    expect(missing.body.code).toBe('SUBKIND_MISSING');
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });

  it('добавить: сумма 0 или строкой, без вида, месяц 13, подвид строкой — 400', async () => {
    for (const patch of [
      { amount: 0 }, { amount: '800' }, { amount: 800.005 }, { kind_id: null }, { month: '2026-13' }, { subkind_id: '9' },
    ]) {
      const res = await add(patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
    }
    expect(deductions.addDeduction).not.toHaveBeenCalled();
  });

  it('изменить: только удержание «штата зарплаты»; было и стало в аудите, без изменений — аудита нет', async () => {
    const patch = { kind_id: 4, subkind_id: null, month: '2026-10', amount: 800 };
    deductions.getDeduction.mockResolvedValue(DEDUCTION);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValueOnce(false);
    const denied = makeRes();
    await deductionsC.update(makeReq({ params: { id: '7' }, body: patch }), denied);
    expect(denied.statusCode).toBe(403);
    expect(deductions.updateDeduction).not.toHaveBeenCalled();

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    const after = { ...DEDUCTION, subkind_id: null, subkind_name: null };
    deductions.updateDeduction.mockImplementationOnce(updateVia(DEDUCTION, after));
    const res = makeRes();
    await deductionsC.update(makeReq({ params: { id: '7' }, body: patch }), res);
    expect(res.body.data).toEqual(after);
    expect(deductions.updateDeduction).toHaveBeenCalledWith(7, { ...patch, ...NO_VIOLATION }, expect.anything());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'user-1', 'STAFF_DEDUCTION_UPDATED',
      expect.objectContaining({
        details: expect.objectContaining({
          source: 'deduction_registry',
          from: expect.objectContaining({ subkind_id: 9 }),
          to: expect.objectContaining({ subkind_id: null }),
        }),
      }),
    );

    audit.logFromRequestWithClient.mockClear();
    deductions.updateDeduction.mockImplementationOnce(updateVia(DEDUCTION, DEDUCTION));
    await deductionsC.update(makeReq({ params: { id: '7' }, body: { ...patch, subkind_id: 9 } }), makeRes());
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();

    deductions.getDeduction.mockResolvedValueOnce(null);
    const missing = makeRes();
    await deductionsC.update(makeReq({ params: { id: '8' }, body: patch }), missing);
    expect(missing.statusCode).toBe(404);
  });

  it('изменить: месяц уволенного — не позже месяца увольнения; тот же месяц — можно', async () => {
    deductions.getDeduction.mockResolvedValue(DEDUCTION);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stays.getEmployeeState.mockResolvedValue({ ...ACTIVE, employment_status: 'fired', dismissal_date: '2026-09-30' });
    deductions.updateDeduction.mockImplementation(updateVia(DEDUCTION, DEDUCTION));
    const patch = { kind_id: 4, subkind_id: 9, amount: 900 };

    const sameMonth = makeRes();
    await deductionsC.update(makeReq({ params: { id: '7' }, body: { ...patch, month: '2026-10' } }), sameMonth);
    expect(sameMonth.statusCode).toBe(200);

    const later = makeRes();
    await deductionsC.update(makeReq({ params: { id: '7' }, body: { ...patch, month: '2026-11' } }), later);
    expect(later.statusCode).toBe(400);

    const earlier = makeRes();
    await deductionsC.update(makeReq({ params: { id: '7' }, body: { ...patch, month: '2026-09' } }), earlier);
    expect(earlier.statusCode).toBe(200);
    expect(deductions.updateDeduction).toHaveBeenCalledTimes(2);
  });

  it('удалить: аудит с source; чужое — 403', async () => {
    deductions.getDeduction.mockResolvedValue(DEDUCTION);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValueOnce(false);
    const denied = makeRes();
    await deductionsC.remove(makeReq({ params: { id: '7' } }), denied);
    expect(denied.statusCode).toBe(403);
    expect(deductions.deleteDeduction).not.toHaveBeenCalled();

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    deductions.deleteDeduction.mockImplementation(async (_id, _deleter, onDeleted) => {
      await onDeleted?.('tx', DEDUCTION);
      return { deduction: { ...DEDUCTION, deleted_at: '2026-12-10T08:00:00.000000Z' }, already: false };
    });
    const res = makeRes();
    await deductionsC.remove(makeReq({ params: { id: '7' } }), res);
    expect(res.statusCode).toBe(200);
    expect(deductions.deleteDeduction).toHaveBeenCalledWith(7, { userId: 'user-1', name: 'Иванова А.П.' }, expect.any(Function));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'STAFF_DEDUCTION_DELETED',
      expect.objectContaining({ entityId: '7', details: expect.objectContaining({ source: 'deduction_registry' }) }),
    );
  });
});

describe('«Доплата за проживание»: квартиры «Проживания»', () => {
  const body = { employee_id: 42, check_in: '2026-10-01', check_out: null, amount: 630, address: '  ул. Рабочая,  5 ' };
  const APARTMENT = {
    id: 7, employee_id: 42, full_name: 'Каримов Акмал', department: null, position: null, kind: 'apartment',
    check_in: '2026-10-01', check_out: null, address: 'ул. Рабочая, 5', amount: '630.00',
  };

  it('добавить: квартира с суммой, адрес без лишних пробелов; аудит проживания с source', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stays.addStay.mockResolvedValue(APARTMENT);
    const res = makeRes();
    await housingC.add(makeReq({ body }), res);
    expect(res.statusCode).toBe(200);
    expect(stays.addStay).toHaveBeenCalledWith(42, {
      kind: 'apartment', check_in: '2026-10-01', check_out: null, amount: 630, address: 'ул. Рабочая, 5',
    });
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'DORMITORY_STAY_ADDED',
      expect.objectContaining({ entityId: '7', details: expect.objectContaining({ source: 'housing_registry', kind: 'apartment' }) }),
    );
  });

  it('добавить: не «штат зарплаты» — 403; пересечение — 409; доплата за общежитие — 409 с текстом', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValueOnce(false);
    const denied = makeRes();
    await housingC.add(makeReq({ body }), denied);
    expect(denied.statusCode).toBe(403);
    expect(stays.addStay).not.toHaveBeenCalled();

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stays.addStay.mockResolvedValueOnce('overlap');
    const overlap = makeRes();
    await housingC.add(makeReq({ body }), overlap);
    expect(overlap.statusCode).toBe(409);
    expect(overlap.body.code).toBe('DORMITORY_OVERLAP');

    stays.addStay.mockRejectedValueOnce(new DormitoryAllowanceConflictError(
      'HAS_DORMITORY_ALLOWANCE', 'С 01.11.2026 у сотрудника доплата за общежитие',
    ));
    const conflict = makeRes();
    await housingC.add(makeReq({ body }), conflict);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).toEqual({
      success: false, error: 'С 01.11.2026 у сотрудника доплата за общежитие', code: 'HAS_DORMITORY_ALLOWANCE',
    });
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('добавить: без суммы, сумма 0 или строкой, выезд не позже въезда, без сотрудника — 400', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    const bodies = [
      { ...body, amount: undefined }, { ...body, amount: 0 }, { ...body, amount: '630' }, { ...body, amount: 630.005 },
      { ...body, check_out: '2026-10-01' }, { ...body, check_in: '2026-02-31' }, { ...body, employee_id: undefined },
    ];
    for (const bad of bodies) {
      const res = makeRes();
      await housingC.add(makeReq({ body: bad }), res);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(stays.addStay).not.toHaveBeenCalled();
  });

  it('изменить и удалить — только квартиру «штата зарплаты»; общежитие — 404', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stays.getStay.mockResolvedValue(APARTMENT);
    stays.updateStay.mockResolvedValueOnce({ before: APARTMENT, after: { ...APARTMENT, check_out: '2026-11-01' } });
    const res = makeRes();
    await housingC.update(makeReq({ params: { id: '7' }, body: { ...body, check_out: '2026-11-01' } }), res);
    expect(res.statusCode).toBe(200);
    expect(stays.updateStay).toHaveBeenCalledWith(7, expect.objectContaining({ check_out: '2026-11-01', amount: 630 }));
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'DORMITORY_STAY_UPDATED', expect.objectContaining({ entityId: '7' }),
    );

    stays.deleteStay.mockResolvedValueOnce(APARTMENT);
    const removed = makeRes();
    await housingC.remove(makeReq({ params: { id: '7' } }), removed);
    expect(removed.statusCode).toBe(200);

    stays.getStay.mockResolvedValue({ ...APARTMENT, kind: 'dormitory', amount: null });
    const dormitory = makeRes();
    await housingC.remove(makeReq({ params: { id: '7' } }), dormitory);
    expect(dormitory.statusCode).toBe(404);

    stays.getStay.mockResolvedValue(APARTMENT);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(false);
    const foreign = makeRes();
    await housingC.update(makeReq({ params: { id: '7' }, body }), foreign);
    expect(foreign.statusCode).toBe(403);
    expect(stays.updateStay).toHaveBeenCalledTimes(1);
    expect(stays.deleteStay).toHaveBeenCalledTimes(1);
  });
});

describe('«Доплата»: плановая', () => {
  const body = { employee_id: 42, amount: 5000, date_from: '2026-10-01', date_to: '2026-12-31' };

  it('добавление при уже действующей — 409, без аудита', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplements.savePlannedSupplement.mockResolvedValue({ status: 'exists' });
    const res = makeRes();
    await supplementsC.addPlanned(makeReq({ body }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('SUPPLEMENT_EXISTS');
    expect(supplements.savePlannedSupplement).toHaveBeenCalledWith(expect.objectContaining({ onlyIfNone: true }));
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('изменение и снятие — одно событие PAYROLL_PLANNED_SUPPLEMENT_SET', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplements.savePlannedSupplement.mockResolvedValue({ status: 'saved', previous: null });
    const { employee_id: _employeeId, ...fields } = body;
    await supplementsC.setPlanned(makeReq({ params: { empId: '42' }, body: fields }), makeRes());
    await supplementsC.removePlanned(makeReq({ params: { empId: '42' } }), makeRes());
    expect(supplements.savePlannedSupplement).toHaveBeenNthCalledWith(1, expect.objectContaining({
      employeeId: 42, value: { amount: 5000, dateFrom: '2026-10-01', dateTo: '2026-12-31' }, onlyIfNone: false,
    }));
    expect(supplements.savePlannedSupplement).toHaveBeenNthCalledWith(2, expect.objectContaining({ value: null }));
    expect(audit.logFromRequest.mock.calls.map(call => call[2]))
      .toEqual(['PAYROLL_PLANNED_SUPPLEMENT_SET', 'PAYROLL_PLANNED_SUPPLEMENT_SET']);
  });

  it('любой период по id (337): правка и снятие — сотрудник строки, аудит с period_id', async () => {
    supplements.getPlannedPeriodEmployeeId.mockResolvedValue(42);
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    const previous = { amount: 30000, dateFrom: '2026-10-01', dateTo: '2027-01-31' };
    supplements.rewritePlannedPeriod.mockResolvedValue({ status: 'saved', previous });
    const { employee_id: _employeeId, ...fields } = body;
    const res = makeRes();
    await supplementsC.updatePlannedPeriod(makeReq({ params: { id: '26' }, body: fields }), res);
    await supplementsC.removePlannedPeriod(makeReq({ params: { id: '26' } }), makeRes());
    expect(res.body).toEqual({ success: true, data: { changed: true } });
    expect(supplements.rewritePlannedPeriod.mock.calls.map(call => call[0])).toEqual([
      { employeeId: 42, periodId: 26, value: { amount: 5000, dateFrom: '2026-10-01', dateTo: '2026-12-31' }, createdBy: expect.any(String) },
      { employeeId: 42, periodId: 26, value: null, createdBy: expect.any(String) },
    ]);
    expect(registryScope.canWritePayrollRegistryEmployee).toHaveBeenCalledWith(expect.anything(), 42);
    expect(audit.logFromRequest.mock.calls.map(call => [call[2], call[3].details.period_id, call[3].details.previous]))
      .toEqual([
        ['PAYROLL_PLANNED_SUPPLEMENT_SET', 26, { amount: 30000, date_from: '2026-10-01', date_to: '2027-01-31' }],
        ['PAYROLL_PLANNED_SUPPLEMENT_SET', 26, { amount: 30000, date_from: '2026-10-01', date_to: '2027-01-31' }],
      ]);
  });

  it('любой период по id: нет строки — 404, чужой — 403, пересечение и устаревший — 409, без аудита', async () => {
    const { employee_id: _employeeId, ...fields } = body;
    // Очереди моков — только то, до чего дойдёт запрос: иначе ответы сдвинутся на следующий вызов.
    const call = async (status: string | null, canWrite = true) => {
      supplements.getPlannedPeriodEmployeeId.mockResolvedValueOnce(status === null ? null : 42);
      if (status) registryScope.canWritePayrollRegistryEmployee.mockResolvedValueOnce(canWrite);
      if (status && canWrite) supplements.rewritePlannedPeriod.mockResolvedValueOnce({ status });
      const res = makeRes();
      await supplementsC.updatePlannedPeriod(makeReq({ params: { id: '26' }, body: fields }), res);
      return [res.statusCode, res.body.code ?? res.body.error];
    };
    expect(await call(null)).toEqual([404, 'Доплата не найдена']);
    expect(await call('saved', false)).toEqual([403, 'Нет доступа к сотруднику']);
    expect(await call('exists')).toEqual([409, 'SUPPLEMENT_EXISTS']);
    expect(await call('stale')).toEqual([409, 'SUPPLEMENT_STALE']);
    const bad = makeRes();
    await supplementsC.updatePlannedPeriod(makeReq({ params: { id: 'abc' }, body: fields }), bad);
    expect(bad.statusCode).toBe(404);
    expect(supplements.rewritePlannedPeriod).toHaveBeenCalledTimes(2);
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('без «по» — бессрочно: dateTo null', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplements.savePlannedSupplement.mockResolvedValue({ status: 'saved', previous: null });
    const { date_to: _dateTo, ...open } = body;
    const res = makeRes();
    await supplementsC.addPlanned(makeReq({ body: open }), res);
    await supplementsC.addPlanned(makeReq({ body: { ...open, date_to: null } }), makeRes());
    expect(res.statusCode).toBe(200);
    expect(supplements.savePlannedSupplement.mock.calls.map(call => call[0].value)).toEqual([
      { amount: 5000, dateFrom: '2026-10-01', dateTo: null, comment: null },
      { amount: 5000, dateFrom: '2026-10-01', dateTo: null, comment: null },
    ]);
  });

  it('364: комментарий — без пробелов по краям, пусто — null; у правки периода без ключа — undefined (оставить)', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplements.savePlannedSupplement.mockResolvedValue({ status: 'saved', previous: null });
    supplements.getPlannedPeriodEmployeeId.mockResolvedValue(42);
    supplements.rewritePlannedPeriod.mockResolvedValue({
      status: 'saved',
      previous: { amount: 5000, dateFrom: '2026-10-01', dateTo: '2026-12-31', comment: 'Было' },
      next: { amount: 5000, dateFrom: '2026-10-01', dateTo: '2026-12-31', comment: 'Было' },
    });
    const { employee_id: _employeeId, ...fields } = body;
    await supplementsC.addPlanned(makeReq({ body: { ...body, comment: '  Совмещение секретаря ' } }), makeRes());
    await supplementsC.addPlanned(makeReq({ body: { ...body, comment: '   ' } }), makeRes());
    expect(supplements.savePlannedSupplement.mock.calls.map(call => call[0].value.comment))
      .toEqual(['Совмещение секретаря', null]);

    await supplementsC.updatePlannedPeriod(makeReq({ params: { id: '26' }, body: fields }), makeRes());
    await supplementsC.updatePlannedPeriod(makeReq({ params: { id: '26' }, body: { ...fields, comment: null } }), makeRes());
    expect(supplements.rewritePlannedPeriod.mock.calls.map(call => 'comment' in call[0].value
      ? call[0].value.comment : 'нет ключа')).toEqual([undefined, null]);
    // Аудит — записанное значение (комментарий уже разрешён сервисом).
    expect(audit.logFromRequest.mock.calls.at(-1)?.[3].details.planned_supplement)
      .toEqual({ amount: 5000, date_from: '2026-10-01', date_to: '2026-12-31', comment: 'Было' });

    const long = makeRes();
    await supplementsC.addPlanned(makeReq({ body: { ...body, comment: 'я'.repeat(501) } }), long);
    expect(long.statusCode).toBe(400);
    expect(long.body.error).toBe('Комментарий — не больше 500 символов');
    const notText = makeRes();
    await supplementsC.addPlanned(makeReq({ body: { ...body, comment: 5 } }), notText);
    expect(notText.statusCode).toBe(400);
    expect(supplements.savePlannedSupplement).toHaveBeenCalledTimes(2);
  });

  it('окончание раньше начала, третий знак у суммы — 400; чужой — 403', async () => {
    const order = makeRes();
    await supplementsC.addPlanned(makeReq({ body: { ...body, date_to: '2026-09-30' } }), order);
    expect(order.statusCode).toBe(400);

    const decimals = makeRes();
    await supplementsC.addPlanned(makeReq({ body: { ...body, amount: 5000.005 } }), decimals);
    expect(decimals.statusCode).toBe(400);
    expect(decimals.body.error).toBe('Не больше двух знаков после запятой');

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(false);
    const denied = makeRes();
    await supplementsC.addPlanned(makeReq({ body }), denied);
    expect(denied.statusCode).toBe(403);
    expect(supplements.savePlannedSupplement).not.toHaveBeenCalled();
  });
});

describe('«Доплата»: разовая', () => {
  const ONE_TIME = {
    id: 5, employee_id: 42, full_name: 'Каримов Акмал', month: '2026-10', amount: '10000.00', reason: 'Премия', files: [],
  };

  it('список: признак правки по статусу и отделу охвата, сам отдел клиенту не уходит', async () => {
    const base = { full_name: 'Каримов Акмал', department: 'ЛИНИЯ', position: null, amount: '10000.00', comment: null };
    supplements.listSupplements.mockResolvedValue([
      { ...base, kind: 'one_time', id: 5, employee_id: 42, month: '2026-10', reason: 'Премия', date_from: null,
        date_to: null, files: [], employment_status: 'fired', dismissal_date: '2026-11-15', department_id: 'd-7' },
      { ...base, kind: 'planned', id: 6, employee_id: 43, month: null, reason: null, date_from: '2026-10-01',
        date_to: null, files: [], employment_status: 'active', dismissal_date: null, department_id: 'd-1' },
    ]);
    const canEdit = vi.fn((employee: { department_id: string | null }) => employee.department_id === 'd-7');
    oneTimeScope.resolveOneTimeEditPredicate.mockResolvedValue(canEdit);
    const res = makeRes();
    await supplementsC.list(makeReq(), res);
    expect(supplements.listSupplements).toHaveBeenCalledWith({ ...SCOPE, includeDeleted: false });
    expect(canEdit).toHaveBeenCalledWith({ id: 42, employment_status: 'fired', department_id: 'd-7' });
    expect(res.body.data.map((row: Record<string, unknown>) => [row.employee_id, row.can_edit, 'department_id' in row]))
      .toEqual([[42, true, false], [43, false, false]]);
    expect(res.body.data[0]).toMatchObject({ employment_status: 'fired', dismissal_date: '2026-11-15' });
  });

  it('добавление: основание без лишних пробелов, аудит — в транзакции доплаты', async () => {
    supplements.addOneTimeSupplement.mockImplementation(async (_employeeId, _input, options) => {
      await options.audit('tx-client', ONE_TIME);
      return ONE_TIME;
    });
    const res = makeRes();
    await supplementsC.addOneTime(makeReq({
      body: { employee_id: 42, month: '2026-10', amount: 10000, reason: '  Премия  ' },
    }), res);
    expect(res.statusCode).toBe(200);
    expect(supplements.addOneTimeSupplement).toHaveBeenCalledWith(
      42, { month: '2026-10', amount: 10000, reason: 'Премия' }, expect.objectContaining({ files: [] }),
    );
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx-client', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED',
      expect.objectContaining({ entityId: '5' }),
    );
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('пустое основание, месяц 13, третий знак у суммы — 400', async () => {
    for (const patch of [{ reason: '   ' }, { month: '2026-13' }, { amount: 10000.005 }]) {
      const res = makeRes();
      await supplementsC.addOneTime(makeReq({
        body: { employee_id: 42, month: '2026-10', amount: 10000, reason: 'Премия', ...patch },
      }), res);
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
    }
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('правка и удаление: право проверяется по сотруднику строки', async () => {
    supplements.getOneTimeSupplement.mockResolvedValue(ONE_TIME);
    oneTimeScope.checkOneTimeWritable.mockResolvedValue({ denied: [42], allowed: new Map() });
    const res = makeRes();
    await supplementsC.removeOneTime(makeReq({ params: { id: '5' } }), res);
    expect(res.statusCode).toBe(403);
    expect(oneTimeScope.checkOneTimeWritable).toHaveBeenCalledWith(expect.anything(), [42]);
    expect(supplements.deleteOneTimeSupplement).not.toHaveBeenCalled();

    supplements.getOneTimeSupplement.mockResolvedValue(null);
    const missing = makeRes();
    await supplementsC.updateOneTime(makeReq({ params: { id: '6' }, body: {} }), missing);
    expect(missing.statusCode).toBe(404);
  });
});

describe('«Без проезда»', () => {
  const STOP = {
    id: 3, employee_id: 42, full_name: 'Каримов Акмал', department: null, position: null,
    date_from: '2026-08-01', date_to: null,
  };

  it('пересечение — 409; «по» раньше «с» — 400', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stops.addCompensationStop.mockResolvedValue('overlap');
    const res = makeRes();
    await stopsC.add(makeReq({ body: { employee_id: 42, date_from: '2026-08-01' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('STOP_OVERLAP');
    expect(stops.addCompensationStop).toHaveBeenCalledWith(42, { date_from: '2026-08-01', date_to: null });

    const order = makeRes();
    await stopsC.add(makeReq({ body: { employee_id: 42, date_from: '2026-08-01', date_to: '2026-07-31' } }), order);
    expect(order.statusCode).toBe(400);
  });

  it('возобновили — «по»: аудит «было → стало»', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    stops.getCompensationStop.mockResolvedValue(STOP);
    stops.updateCompensationStop.mockResolvedValue({ before: STOP, after: { ...STOP, date_to: '2026-10-31' } });
    const res = makeRes();
    await stopsC.update(makeReq({ params: { id: '3' }, body: { date_from: '2026-08-01', date_to: '2026-10-31' } }), res);
    expect(res.body.data.date_to).toBe('2026-10-31');
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_COMPENSATION_STOP_UPDATED',
      expect.objectContaining({ details: expect.objectContaining({ to: expect.objectContaining({ date_to: '2026-10-31' }) }) }),
    );
  });
});

describe('«Без переработки»', () => {
  const STOP = {
    id: 5, employee_id: 42, full_name: 'Каримов Акмал', department: null, position: null,
    date_from: '2026-09-15', date_to: null,
  };

  it('добавлен — 200 и аудит; пересечение — 409; чужой сотрудник — 403', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    overtimeStops.addOvertimeStop.mockResolvedValue(STOP);
    const res = makeRes();
    await overtimeStopsC.add(makeReq({ body: { employee_id: 42, date_from: '2026-09-15' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual(STOP);
    expect(overtimeStops.addOvertimeStop).toHaveBeenCalledWith(42, { date_from: '2026-09-15', date_to: null });
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_OVERTIME_STOP_ADDED',
      expect.objectContaining({ entityType: 'payroll_overtime_stops', entityId: '5' }),
    );

    overtimeStops.addOvertimeStop.mockResolvedValue('overlap');
    const overlap = makeRes();
    await overtimeStopsC.add(makeReq({ body: { employee_id: 42, date_from: '2026-09-15' } }), overlap);
    expect(overlap.statusCode).toBe(409);
    expect(overlap.body.code).toBe('OVERTIME_STOP_OVERLAP');

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(false);
    const denied = makeRes();
    await overtimeStopsC.add(makeReq({ body: { employee_id: 99, date_from: '2026-09-15' } }), denied);
    expect(denied.statusCode).toBe(403);
  });

  it('«по» — аудит «было → стало»; удаление ошибочной строки — аудит; нет строки — 404', async () => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    overtimeStops.getOvertimeStop.mockResolvedValue(STOP);
    overtimeStops.updateOvertimeStop.mockResolvedValue({ before: STOP, after: { ...STOP, date_to: '2026-10-31' } });
    const res = makeRes();
    await overtimeStopsC.update(makeReq({ params: { id: '5' }, body: { date_from: '2026-09-15', date_to: '2026-10-31' } }), res);
    expect(res.body.data.date_to).toBe('2026-10-31');
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_OVERTIME_STOP_UPDATED',
      expect.objectContaining({ details: expect.objectContaining({ to: expect.objectContaining({ date_to: '2026-10-31' }) }) }),
    );

    overtimeStops.deleteOvertimeStop.mockResolvedValue(STOP);
    const removed = makeRes();
    await overtimeStopsC.remove(makeReq({ params: { id: '5' } }), removed);
    expect(removed.statusCode).toBe(200);
    expect(audit.logFromRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'PAYROLL_OVERTIME_STOP_DELETED', expect.objectContaining({ entityId: '5' }),
    );

    overtimeStops.getOvertimeStop.mockResolvedValue(null);
    const missing = makeRes();
    await overtimeStopsC.remove(makeReq({ params: { id: '6' } }), missing);
    expect(missing.statusCode).toBe(404);
  });
});

describe('«Расчёты по дням»', () => {
  const ROW = {
    id: 7, employee_id: 42, full_name: 'Каримов Акмал', department: null, position: null,
    date_from: '2026-11-01', date_to: null,
  };
  /** Сервис зовёт аудит тем же клиентом транзакции — как настоящий. */
  const withAudit = (result: unknown, ...rows: unknown[]) => async (...args: unknown[]) => {
    const auditFn = args[args.length - 1] as (client: unknown, ...rest: unknown[]) => Promise<void>;
    await auditFn({ tx: true }, ...rows);
    return result;
  };

  beforeEach(() => {
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
  });

  it('добавление: месяцы → 1-е и последнее число, аудит в транзакции, сброс счётчика', async () => {
    byDays.addSalaryByDays.mockImplementation(withAudit({ row: ROW, created: true }, ROW));
    const res = makeRes();
    await byDaysC.add(makeReq({ body: { employee_id: 42, month_from: '2026-11', month_to: '2027-02' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual(ROW);
    expect(byDays.addSalaryByDays).toHaveBeenCalledWith(42, { date_from: '2026-11-01', date_to: '2027-02-28' }, expect.any(Function));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      { tx: true }, expect.anything(), 'user-1', 'PAYROLL_SALARY_BY_DAYS_ADDED',
      expect.objectContaining({ entityType: 'payroll_salary_by_days', entityId: '7' }),
    );
    expect(audit.logFromRequest).not.toHaveBeenCalled();
    expect(liveCounter.resetLiveCounterCache).toHaveBeenCalledTimes(1);
  });

  it('повтор того же периода — 200, та же строка, без аудита и сброса', async () => {
    byDays.addSalaryByDays.mockResolvedValue({ row: ROW, created: false });
    const res = makeRes();
    await byDaysC.add(makeReq({ body: { employee_id: 42, month_from: '2026-11' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual(ROW);
    expect(byDays.addSalaryByDays).toHaveBeenCalledWith(42, { date_from: '2026-11-01', date_to: null }, expect.any(Function));
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
    expect(liveCounter.resetLiveCounterCache).not.toHaveBeenCalled();
  });

  it('пересечение — 409; «по» раньше «с» и не месяц — 400; чужой — 403', async () => {
    byDays.addSalaryByDays.mockResolvedValue('overlap');
    const overlap = makeRes();
    await byDaysC.add(makeReq({ body: { employee_id: 42, month_from: '2026-11' } }), overlap);
    expect(overlap.statusCode).toBe(409);
    expect(overlap.body.code).toBe('SALARY_BY_DAYS_OVERLAP');

    for (const body of [
      { employee_id: 42, month_from: '2026-12', month_to: '2026-11' },
      { employee_id: 42, month_from: '2026-11-15' },
      { employee_id: 42, month_from: '2026-13' },
    ]) {
      const bad = makeRes();
      await byDaysC.add(makeReq({ body }), bad);
      expect(bad.statusCode, JSON.stringify(body)).toBe(400);
    }

    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(false);
    const denied = makeRes();
    await byDaysC.add(makeReq({ body: { employee_id: 99, month_from: '2026-11' } }), denied);
    expect(denied.statusCode).toBe(403);
    expect(liveCounter.resetLiveCounterCache).not.toHaveBeenCalled();
  });

  it('закрыть: «было → стало» в аудите; те же месяцы — без аудита и сброса', async () => {
    const closed = { ...ROW, date_to: '2026-11-30' };
    byDays.getSalaryByDays.mockResolvedValue(ROW);
    byDays.updateSalaryByDays.mockImplementation(withAudit({ before: ROW, after: closed, changed: true }, ROW, closed));
    const res = makeRes();
    await byDaysC.update(makeReq({ params: { id: '7' }, body: { month_from: '2026-11', month_to: '2026-11' } }), res);
    expect(res.body.data.date_to).toBe('2026-11-30');
    expect(byDays.updateSalaryByDays).toHaveBeenCalledWith(7, { date_from: '2026-11-01', date_to: '2026-11-30' }, expect.any(Function));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      { tx: true }, expect.anything(), 'user-1', 'PAYROLL_SALARY_BY_DAYS_UPDATED',
      expect.objectContaining({ details: { from: expect.objectContaining({ date_to: null }), to: expect.objectContaining({ date_to: '2026-11-30' }) } }),
    );
    expect(liveCounter.resetLiveCounterCache).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    registryScope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    byDays.getSalaryByDays.mockResolvedValue(closed);
    byDays.updateSalaryByDays.mockResolvedValue({ before: closed, after: closed, changed: false });
    const same = makeRes();
    await byDaysC.update(makeReq({ params: { id: '7' }, body: { month_from: '2026-11', month_to: '2026-11' } }), same);
    expect(same.statusCode).toBe(200);
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
    expect(liveCounter.resetLiveCounterCache).not.toHaveBeenCalled();
  });

  it('удаление — аудит и сброс; второй раз строки нет — 404', async () => {
    byDays.getSalaryByDays.mockResolvedValue(ROW);
    byDays.deleteSalaryByDays.mockImplementation(withAudit(ROW, ROW));
    const removed = makeRes();
    await byDaysC.remove(makeReq({ params: { id: '7' } }), removed);
    expect(removed.statusCode).toBe(200);
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      { tx: true }, expect.anything(), 'user-1', 'PAYROLL_SALARY_BY_DAYS_DELETED', expect.objectContaining({ entityId: '7' }),
    );
    expect(liveCounter.resetLiveCounterCache).toHaveBeenCalledTimes(1);

    byDays.getSalaryByDays.mockResolvedValue(null);
    const missing = makeRes();
    await byDaysC.remove(makeReq({ params: { id: '7' } }), missing);
    expect(missing.statusCode).toBe(404);
  });

  it('список — охват «штата зарплаты» и can_edit по строке', async () => {
    byDays.listSalaryByDays.mockResolvedValue([ROW, { ...ROW, id: 8, employee_id: 99 }]);
    const res = makeRes();
    await byDaysC.list(makeReq(), res);
    expect(byDays.listSalaryByDays).toHaveBeenCalledWith(SCOPE);
    expect(res.body.data.map((row: { can_edit: boolean }) => row.can_edit)).toEqual([true, false]);
  });
});

describe('экспорт', () => {
  it('неизвестная таблица — 404', async () => {
    for (const table of ['unknown', 'constructor', '__proto__']) {
      const res = makeRes();
      await registryC.exportTable(makeReq({ params: { table } }), res);
      expect(res.statusCode, table).toBe(404);
    }
  });

  it('«Без переработки», «Расчёты по дням» и «Расчёты» — таблицы известны: пустой снимок — 400, не 404', async () => {
    for (const table of ['overtime-stops', 'salary-by-days', 'calc']) {
      const res = makeRes();
      await registryC.exportTable(makeReq({ params: { table } }), res);
      expect(res.statusCode, table).toBe(400);
    }
  });
});
