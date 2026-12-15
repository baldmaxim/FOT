import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const { pgQuery, pgQueryOne, pgExecute, pgTx } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  pgQueryOne: vi.fn(),
  pgExecute: vi.fn(),
  pgTx: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: pgExecute,
  withTransaction: pgTx,
}));

const mockedState = vi.hoisted(() => ({
  scope: 'all' as 'all' | 'department' | 'self' | null,
}));

vi.mock('../services/schedule.service.js', () => ({
  resolveSchedule: vi.fn(),
  resolveSchedulesBulk: vi.fn(),
  // computeNetWorkHours используется в контроллере при create/update. В наших
  // тестах bulkApplyToBrigades путь его не вызывает, но импорт обязан резолвиться.
  computeNetWorkHours: vi.fn(() => 8),
}));

vi.mock('../services/data-scope.service.js', () => ({
  resolveRequestDataScope: vi.fn(async () => mockedState.scope),
  canAccessEmployeeInScope: vi.fn(async () => true),
  resolveScopedDepartmentIds: vi.fn(async (req: AuthenticatedRequest, departmentIds?: string[] | null) => {
    if (mockedState.scope !== 'department') {
      return departmentIds || [];
    }
    const allowedDepartmentId = req.user.department_id;
    return (departmentIds || []).filter(departmentId => departmentId === allowedDepartmentId);
  }),
  canWriteEmployeeInScope: vi.fn(async () => true),
  resolveWritableScopedDepartmentIds: vi.fn(async (req: AuthenticatedRequest, departmentIds?: string[] | null) => {
    if (mockedState.scope !== 'department') {
      return departmentIds || [];
    }
    const allowedDepartmentId = req.user.department_id;
    return (departmentIds || []).filter(departmentId => departmentId === allowedDepartmentId);
  }),
}));

// collectDeptIds расширяет выбранную бригаду дочерними отделами. В юнит-тестах
// бригады плоские → возвращаем сам id (детерминированно, без обращения к БД).
vi.mock('../services/skud-shared.service.js', () => ({
  collectDeptIds: vi.fn(async (id: string) => [id]),
}));

const emitDomainChangeMock = vi.hoisted(() => vi.fn());
vi.mock('../services/realtime-broadcast.service.js', () => ({
  emitDomainChange: emitDomainChangeMock,
}));

const readScopeMock = vi.hoisted(() => vi.fn(async (_req: unknown, ids: number[]) => ids));
vi.mock('../services/employee-scope-filter.service.js', () => ({
  filterEmployeeIdsByReadScope: readScopeMock,
}));

// След смены графика проверяется отдельно (schedule-audit.helpers.test.ts): здесь
// хелпер просто выполняет операцию, чтобы очереди моков pgQuery не сдвигались.
const runWithScheduleAuditMock = vi.hoisted(() => vi.fn(
  async (_client: unknown, _req: unknown, _input: unknown, run: () => Promise<unknown>) => run(),
));
vi.mock('./schedule-audit.helpers.js', () => ({
  runWithScheduleAudit: runWithScheduleAuditMock,
}));

// След правок шаблона проверяется отдельно (schedule-template-audit.helpers.test.ts): здесь — вызван ли.
const templateAuditMock = vi.hoisted(() => ({
  logScheduleTemplateCreated: vi.fn(async () => undefined),
  logScheduleTemplateUpdated: vi.fn(async () => true),
  logScheduleTemplateArchived: vi.fn(async () => undefined),
}));
vi.mock('./schedule-template-audit.helpers.js', () => templateAuditMock);

import { scheduleController, EMPLOYEE_ASSIGNMENTS_MAX_IDS } from './schedule.controller.js';

const BRIGADE_1 = '11111111-1111-4111-8111-111111111111';
const BRIGADE_2 = '22222222-2222-4222-8222-222222222222';
const SCHEDULE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeReq(overrides: Partial<AuthenticatedRequest> = {}): AuthenticatedRequest {
  return {
    params: {},
    query: {},
    body: {},
    user: {
      id: 'user-1',
      email: 'admin@example.com',
      position_type: 'admin',
      employee_id: 7,
      department_id: BRIGADE_1,
      is_approved: true,
      two_factor_enabled: false,
      two_factor_verified: true,
    },
    ...overrides,
  } as AuthenticatedRequest;
}

function makeRes() {
  const response = {
    statusCode: 200,
    payload: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.payload = body;
      return this;
    },
  };

  return response as Response & { statusCode: number; payload: unknown };
}

/**
 * Контроллер теперь оборачивает мутации в withTransaction(client => ...).
 * Фейковый клиент маршрутизирует SQL в те же моки query/queryOne/execute,
 * что и прод-хелперы (INSERT…RETURNING, SELECT…WHERE a.id=$1 и SELECT по work_schedules
 * → queryOne, прочие SELECT → query, UPDATE/DELETE → execute) — существующие моки и
 * ассерты тестов остаются валидными.
 */
function makeTxClient() {
  return {
    query: async (sql: string, params?: unknown[]) => {
      const lower = sql.trimStart().toLowerCase();
      if (lower.startsWith('insert')) {
        const row = await pgQueryOne(sql, params);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (lower.startsWith('select')) {
        if (lower.includes('where a.id = $1') || lower.includes('from work_schedules')) {
          const row = await pgQueryOne(sql, params);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        const selected = (await pgQuery(sql, params)) ?? [];
        // Массовые фикстуры хранят назначения нескольких сотрудников. Транзакция читает только одного.
        const rows = lower.includes('from employee_schedule_assignments') && lower.includes('employee_id = $1')
          ? selected.filter((row: { employee_id?: number }) => row.employee_id == null || row.employee_id === params?.[0])
          : selected;
        return { rows, rowCount: rows.length };
      }
      if (lower.startsWith('update') || lower.startsWith('delete')) {
        const n = await pgExecute(sql, params);
        return { rows: [], rowCount: typeof n === 'number' ? n : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

const installDefaultTx = () => {
  pgTx.mockImplementation(async (fn: (client: unknown) => unknown) => fn(makeTxClient()));
};

describe('scheduleController.listEmployeeAssignments (GET) / listEmployeeAssignmentsPost (POST)', () => {
  beforeEach(() => {
    pgQuery.mockReset().mockResolvedValue([{ id: 'as-1', employee_id: 1 }]);
    readScopeMock.mockReset().mockImplementation(async (_req: unknown, ids: number[]) => ids);
  });

  it('GET: прежнее поведение — id из query без фильтра скоупа', async () => {
    const res = makeRes();
    await scheduleController.listEmployeeAssignments(makeReq({ query: { employee_ids: '1,2' } }), res);
    expect(res.statusCode).toBe(200);
    expect(pgQuery.mock.calls[0][1][0]).toEqual([1, 2]);
    expect(readScopeMock).not.toHaveBeenCalled();
    expect(res.payload).toEqual({ success: true, data: [{ id: 'as-1', employee_id: 1 }] });
  });

  it('GET: без employee_ids — 400', async () => {
    const res = makeRes();
    await scheduleController.listEmployeeAssignments(makeReq(), res);
    expect(res.statusCode).toBe(400);
  });

  it('POST: пустой, некорректный и больше лимита — 400 без запроса в БД', async () => {
    const tooMany = Array.from({ length: EMPLOYEE_ASSIGNMENTS_MAX_IDS + 1 }, (_, i) => i + 1);
    for (const body of [{}, { employee_ids: [] }, { employee_ids: [1, 'x'] }, { employee_ids: [0] }, { employee_ids: [1.5] }, { employee_ids: tooMany }]) {
      const res = makeRes();
      await scheduleController.listEmployeeAssignmentsPost(makeReq({ body }), res);
      expect(res.statusCode).toBe(400);
    }
    expect(pgQuery).not.toHaveBeenCalled();
  });

  it('POST: 1000 уникальных id с дублями принимаются, дубли схлопнуты', async () => {
    const ids = Array.from({ length: EMPLOYEE_ASSIGNMENTS_MAX_IDS }, (_, i) => i + 1);
    const res = makeRes();
    await scheduleController.listEmployeeAssignmentsPost(makeReq({ body: { employee_ids: [...ids, 1, 2] } }), res);
    expect(res.statusCode).toBe(200);
    expect(readScopeMock.mock.calls[0][1]).toEqual(ids);
  });

  it('POST: чужие id отбрасываются скоупом чтения', async () => {
    readScopeMock.mockResolvedValue([2]);
    const res = makeRes();
    await scheduleController.listEmployeeAssignmentsPost(makeReq({ body: { employee_ids: [1, 2] } }), res);
    expect(pgQuery.mock.calls[0][1][0]).toEqual([2]);
    expect(res.statusCode).toBe(200);
  });

  it('POST: никого не видно — пустой ответ без запроса в БД', async () => {
    readScopeMock.mockResolvedValue([]);
    const res = makeRes();
    await scheduleController.listEmployeeAssignmentsPost(makeReq({ body: { employee_ids: [5] } }), res);
    expect(res.payload).toEqual({ success: true, data: [] });
    expect(pgQuery).not.toHaveBeenCalled();
  });
});

describe('scheduleController.bulkApplyToBrigades', () => {
  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
  });

  it('rejects invalid payload before touching the database', async () => {
    const req = makeReq({
      body: {
        department_ids: ['not-a-uuid'],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(400);
    expect(pgQuery).not.toHaveBeenCalled();
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('assigns a schedule to active employees from selected brigades', async () => {
    // Бэйс-маршрутизация SELECT'ов: org_departments → 2 бригады, employees → 101,102,
    // employee_schedule_assignments → у 102 уже есть назначение от 2026-04-01.
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [
          { id: BRIGADE_1, name: 'Бр. Монолит', kind: 'brigade' },
          { id: BRIGADE_2, name: ' бр. Отделка ', kind: 'brigade' },
        ];
      }
      if (lower.includes('from employees')) {
        return [{ id: 101 }, { id: 102 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        return [
          {
            id: 'existing-102',
            employee_id: 102,
            schedule_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            effective_from: '2026-04-01',
            effective_to: null,
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    // Внутри assignEmployeeSchedule выполняется queryOne SELECT ... WHERE a.id = $1
    // (загрузка возвращаемой строки) и queryOne INSERT ... RETURNING id.
    // Любая возвращённая запись подходит — мы проверяем только агрегаты в ответе.
    let insertCounter = 0;
    pgQueryOne.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.startsWith('insert into employee_schedule_assignments')) {
        insertCounter += 1;
        return { id: `new-${insertCounter}` };
      }
      // SELECT ... WHERE a.id = $1 после insert/update
      return { id: 'fetched' };
    });

    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1, BRIGADE_2],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({
      success: true,
      data: {
        departments_processed: 2,
        employees_matched: 2,
        employees_updated: 2,
        employees_failed: 0,
        sample_errors: [],
      },
    });

    // 2 INSERT-а: новые назначения сотрудникам 101 и 102.
    const insertCalls = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().startsWith('insert into employee_schedule_assignments'),
    );
    expect(insertCalls).toHaveLength(2);

    // UPDATE закрывает старое назначение existing-102 предыдущей датой относительно 2026-04-20.
    const updateClosureCalls = pgExecute.mock.calls.filter(([sql, params]) => (
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && sql.toLowerCase().includes('set effective_to')
      && Array.isArray(params)
      && (params as unknown[]).includes('existing-102')
      && (params as unknown[]).includes('2026-04-19')
    ));
    expect(updateClosureCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('resets personal schedules and reports only actually updated employees', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. 1', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 201 }, { id: 202 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        // У 201 есть активное назначение, у 202 нет ничего → reset для 202 вернёт false.
        return [
          {
            id: 'existing-201',
            employee_id: 201,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-04-01',
            effective_to: null,
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pgQueryOne.mockResolvedValue({ id: 'fetched' });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'reset',
        effective_date: '2026-04-25',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({
      success: true,
      data: {
        departments_processed: 1,
        employees_matched: 2,
        employees_updated: 1,
        employees_failed: 0,
        sample_errors: [],
      },
    });

    // Для existing-201 (effective_from < 2026-04-25) reset делает UPDATE effective_to=2026-04-24.
    const updateClosure = pgExecute.mock.calls.find(([sql, params]) => (
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && sql.toLowerCase().includes('set effective_to')
      && Array.isArray(params)
      && (params as unknown[]).includes('existing-201')
      && (params as unknown[]).includes('2026-04-24')
    ));
    expect(updateClosure).toBeTruthy();
  });

  it('rejects departments that are not brigades', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      if (sql.toLowerCase().includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Отдел снабжения', kind: 'department' }];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload).toEqual({ success: false, error: 'Можно выбирать только отделы-бригады' });
    // Дальше списка отделов не уходим.
    expect(pgQuery).toHaveBeenCalledTimes(1);
  });

  it('rejects selection outside department scope', async () => {
    mockedState.scope = 'department';
    const req = makeReq({
      body: {
        department_ids: [BRIGADE_2],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(403);
    expect(res.payload).toEqual({ success: false, error: 'Можно назначать график только по своей бригаде' });
    expect(pgQuery).not.toHaveBeenCalled();
  });

  it('returns success when selected brigades have no active employees', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. 1', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({
      success: true,
      data: {
        departments_processed: 1,
        employees_matched: 0,
        employees_updated: 0,
        employees_failed: 0,
        sample_errors: [],
        note: 'В выбранных бригадах нет активных сотрудников (исключённые из табеля, архивные и уволенные не учитываются)',
      },
    });
  });

  // Регресс: после remove (закрытие effective_to в прошлое) повторный assign того
  // же графика на effective_date === existing.effective_from должен СБРОСИТЬ
  // effective_to в NULL, а не наследовать закрытую дату. Иначе бригада остаётся
  // на default-графике, хотя toast говорит «обновлено N из N».
  // См. план bright-roaming-cocke.md, шаг 1.
  it('in-place UPDATE сбрасывает закрытый effective_to в NULL при assign после remove', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. Курбоншоева', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 92 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        // Состояние после reset: запись того же графика закрыта вчера-2 относительно
        // запрошенной даты. nextAssignment === null. До фикса nextEffectiveTo
        // наследовал '2026-05-15' → видимое окно оставалось закрытым.
        return [
          {
            id: 'existing-92',
            employee_id: 92,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-04-27',
            effective_to: '2026-05-15',
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pgQueryOne.mockResolvedValue({ id: 'existing-92' });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-27',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    expect((res.payload as { data: { employees_updated: number } }).data.employees_updated).toBe(1);

    // UPDATE с effective_to=null (NULL), а не '2026-05-15'.
    const updates = pgExecute.mock.calls.filter(([sql]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && sql.toLowerCase().includes('set schedule_id'));
    expect(updates).toHaveLength(1);
    const [, params] = updates[0];
    expect(Array.isArray(params)).toBe(true);
    expect((params as unknown[])[1]).toBe(null);   // effective_to → NULL
    expect((params as unknown[])[0]).toBe(SCHEDULE_ID); // schedule_id сохраняется
    expect((params as unknown[]).includes('existing-92')).toBe(true);
    // А не наследует закрытую дату:
    expect((params as unknown[]).includes('2026-05-15')).toBe(false);
  });

  // action='shift_start': сдвигает effective_from открытого назначения (effective_to=NULL)
  // назад, поглощая промежуточные исторические фрагменты и обрезая запись, активную на
  // новой дате. Сотрудников без открытого назначения операция не трогает.
  it('shift_start: двигает effective_from открытого назначения и удаляет промежуточные куски', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. Курбоншоева', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 92 }, { id: 999 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        // emp 92: история — два закрытых куска и один открытый, который надо сдвинуть с 2026-05-20 → 2026-04-01.
        // emp 999: НЕТ открытого назначения — должен быть пропущен (employees_updated не растёт).
        return [
          {
            id: 'closed-old',
            employee_id: 92,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-02-02',
            effective_to: '2026-04-12', // покрывает 2026-04-01 — будет обрезано на 2026-03-31
          },
          {
            id: 'between',
            employee_id: 92,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-04-13', // попадает в новый диапазон → DELETE
            effective_to: '2026-04-26',
          },
          {
            id: 'open',
            employee_id: 92,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-05-20',
            effective_to: null,
          },
          {
            id: 'closed-only',
            employee_id: 999,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-01-01',
            effective_to: '2026-03-31',
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pgQueryOne.mockResolvedValue({ id: 'fetched' });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'shift_start',
        effective_date: '2026-04-01',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    const data = (res.payload as { data: { employees_updated: number; employees_matched: number } }).data;
    expect(data.employees_matched).toBe(2);
    expect(data.employees_updated).toBe(1); // emp 999 без открытого — пропущен

    // 1) DELETE промежуточной записи between
    const deleteBetween = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().startsWith('delete from employee_schedule_assignments')
      && Array.isArray(params)
      && (params as unknown[]).includes('between'));
    expect(deleteBetween).toBeTruthy();

    // 2) UPDATE closed-old SET effective_to = 2026-03-31 (prev(2026-04-01))
    const closeOld = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && sql.toLowerCase().includes('set effective_to')
      && Array.isArray(params)
      && (params as unknown[]).includes('closed-old')
      && (params as unknown[]).includes('2026-03-31'));
    expect(closeOld).toBeTruthy();

    // 3) UPDATE open SET effective_from = 2026-04-01
    const shiftOpen = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && sql.toLowerCase().includes('set effective_from')
      && Array.isArray(params)
      && (params as unknown[]).includes('open')
      && (params as unknown[]).includes('2026-04-01'));
    expect(shiftOpen).toBeTruthy();
  });

  // shift_start с новой датой, которая >= effective_from открытого назначения — no-op
  // для этого сотрудника (employees_updated не растёт, никаких UPDATE/DELETE).
  it('shift_start no-op, если новая дата не раньше текущей effective_from открытого', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. 1', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 92 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        return [
          {
            id: 'open',
            employee_id: 92,
            schedule_id: SCHEDULE_ID,
            effective_from: '2026-04-01',
            effective_to: null,
          },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pgQueryOne.mockResolvedValue({ id: 'fetched' });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'shift_start',
        effective_date: '2026-05-01', // позже текущего effective_from
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    expect((res.payload as { data: { employees_updated: number } }).data.employees_updated).toBe(0);
    // Никаких мутаций
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('one failing employee does not abort the batch (allSettled)', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. 1', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 301 }, { id: 302 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        return []; // нет преднастроек → путь Case 3 (INSERT)
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    // Первый INSERT успешен, второй возвращает null → assignEmployeeSchedule
    // бросает «Failed to insert…». allSettled должен это поглотить.
    let insertCounter = 0;
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (sql.toLowerCase().startsWith('insert into employee_schedule_assignments')) {
        insertCounter += 1;
        return insertCounter === 1 ? { id: 'new-1' } : null;
      }
      return { id: 'fetched' };
    });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    const data = (res.payload as { data: Record<string, unknown> }).data;
    expect(data.departments_processed).toBe(1);
    expect(data.employees_matched).toBe(2);
    expect(data.employees_updated).toBe(1);
    expect(data.employees_failed).toBe(1);
    expect((data.sample_errors as string[]).length).toBe(1);
    expect(data.note).toContain('Не удалось обновить 1 из 2');
  });
});

describe('scheduleController.fixEmployeeAssignment', () => {
  const ASSIGN_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const ASSIGN_B = 'bbbbbbbb-2222-4222-9222-bbbbbbbbbbbb';
  const ASSIGN_P = 'cccccccc-3333-4333-a333-cccccccccccc';
  const MISSING = 'dddddddd-4444-4444-b444-dddddddddddd';

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
  });

  const findUpdate = (predicate: (sql: string, params: unknown[]) => boolean) =>
    pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && Array.isArray(params)
      && predicate(sql.toLowerCase(), params as unknown[]),
    );

  it('правит только anchor_date той же записи (id не меняется, без INSERT)', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_A, anchor_date: '2026-02-01' });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A, anchor_date: '2026-02-01' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(200);
    expect((res.payload as { data: { id: string } }).data.id).toBe(ASSIGN_A);

    const upd = findUpdate((sql, params) =>
      sql.includes('anchor_date') && params.includes('2026-02-01') && params.includes(ASSIGN_A));
    expect(upd).toBeTruthy();
    expect(upd?.[0]).not.toMatch(/effective_from\s*=/i);

    const insertCalls = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().startsWith('insert'));
    expect(insertCalls).toHaveLength(0);
  });

  it('anchor_date: null очищает override', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_A, anchor_date: null });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A, anchor_date: null },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(200);
    const upd = findUpdate((sql, params) =>
      sql.includes('anchor_date') && params.includes(null) && params.includes(ASSIGN_A));
    expect(upd).toBeTruthy();
  });

  it('правка effective_from подгоняет effective_to предыдущей записи', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: '2026-02-28' },
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_A, effective_from: '2026-02-15' });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A, effective_from: '2026-02-15' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(200);

    const prevClosure = findUpdate((sql, params) =>
      sql.includes('set effective_to') && params.includes(ASSIGN_P) && params.includes('2026-02-14'));
    expect(prevClosure).toBeTruthy();

    const targetUpdate = findUpdate((sql, params) =>
      sql.includes('effective_from =') && params.includes('2026-02-15') && params.includes(ASSIGN_A));
    expect(targetUpdate).toBeTruthy();
  });

  it('коллизия с активной (открытой) записью → 400, без мутаций', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', effective_to: null },
      { id: ASSIGN_B, schedule_id: SCHEDULE_ID, effective_from: '2026-05-01', effective_to: null },
    ]);

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A, effective_from: '2026-05-01' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(400);
    const text = (res.payload as { error: string }).error;
    // Forward-dating с newFrom = next.effective_from блокируется проверкой
    // «раньше следующего назначения» (ASSIGN_B стартует ровно на newFrom).
    expect(text).toMatch(/раньше следующего|перекрывает/);
    expect(pgExecute).not.toHaveBeenCalled();
  });

  // Регресс УОК_2: открытая запись target и закрытый исторический предшественник
  // с effective_from > newFrom. Старая логика блокировала: prev был ИД-фрагмент,
  // newFrom <= prev.effective_from → «должна быть позже предыдущего назначения».
  // Новая логика поглощает фрагмент DELETE'ом и сдвигает target назад.
  it('back-dating: поглощается закрытый исторический фрагмент с effective_from > newFrom', async () => {
    pgQuery.mockResolvedValue([
      // Закрытый «ИД (объекты) 5/2 +1 суб», как у Корж/Миоков/Узун.
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-04-26', effective_to: '2026-04-29' },
      // Открытый target «5+2 (Линия С/О)».
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-04-30', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_A, effective_from: '2026-04-20' });

    const req = makeReq({
      params: { employeeId: '7' },
      // Двигаем target на дату РАНЬШЕ effective_from закрытого предшественника.
      body: { assignment_id: ASSIGN_A, effective_from: '2026-04-20' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(200);

    // Поглощённый фрагмент удалён.
    const deletedStale = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().startsWith('delete from employee_schedule_assignments')
      && Array.isArray(params)
      && (params as unknown[]).includes(ASSIGN_P));
    expect(deletedStale).toBeTruthy();

    // target сдвинут на 2026-04-20.
    const targetUpdate = findUpdate((sql, params) =>
      /effective_from\s*=/i.test(sql) && params.includes('2026-04-20') && params.includes(ASSIGN_A));
    expect(targetUpdate).toBeTruthy();
  });

  // Forward-dating с частичным overlap: между target и newFrom есть открытый
  // ближний сосед (effective_to=null), его нельзя поглотить без data loss.
  it('forward-dating с частичным overlap соседа → 400 с указанием конфликта', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: null },
      // Сосед открыт (effective_to=null) и стартует между старой target.from и newFrom.
      { id: ASSIGN_B, schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', effective_to: null },
    ]);

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A, effective_from: '2026-04-01' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    // Forward-dating: newFrom=2026-04-01, target=2026-01-01, B=2026-03-01 (open).
    // B попадает в [target.from, newFrom-1] но effective_to=null → не fullyAbsorbed
    // → partialOverlap → 400.
    expect(res.statusCode).toBe(400);
    expect((res.payload as { error: string }).error).toMatch(/перекрывает|раньше следующего/);
    expect(pgExecute).not.toHaveBeenCalled();
  });

  // Регресс УОК_2: у target есть стейл-«предок» с effective_from = newFrom и
  // effective_to строго раньше старого target.effective_from. Старая логика
  // блокировала операцию ошибкой «уже есть назначение». Новая логика поглощает
  // стейл-строку DELETE'ом в той же транзакции и сдвигает effective_from target.
  it('back-dating: поглощённый стейл-предок удаляется, target обновляется', async () => {
    pgQuery.mockResolvedValue([
      // Старый закрытый фрагмент — будет полностью поглощён движением target назад.
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: '2026-02-10' },
      // target начинается позже стейл-предка.
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_A, effective_from: '2026-01-01' });

    const req = makeReq({
      params: { employeeId: '7' },
      // target двигаем на дату стейл-предка.
      body: { assignment_id: ASSIGN_A, effective_from: '2026-01-01' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(200);

    // Стейл-предок удалён.
    const deletedStale = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().startsWith('delete from employee_schedule_assignments')
      && Array.isArray(params)
      && (params as unknown[]).includes(ASSIGN_P));
    expect(deletedStale).toBeTruthy();

    // target обновлён effective_from = 2026-01-01.
    const targetUpdate = findUpdate((sql, params) =>
      /effective_from\s*=/i.test(sql) && params.includes('2026-01-01') && params.includes(ASSIGN_A));
    expect(targetUpdate).toBeTruthy();
  });

  it('назначение не принадлежит сотруднику → 400 not-found', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-01-01', effective_to: null },
    ]);

    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: MISSING, anchor_date: '2026-02-01' },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(400);
    expect((res.payload as { error: string }).error).toContain('не найдено');
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('пустое тело (ни одной даты) → 400 ещё до БД', async () => {
    const req = makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_A },
    });
    const res = makeRes();

    await scheduleController.fixEmployeeAssignment(req, res);

    expect(res.statusCode).toBe(400);
    expect(pgQuery).not.toHaveBeenCalled();
  });
});

describe('scheduleController.listEmployeeHistory + deleteEmployeeAssignment', () => {
  const ASSIGN_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
  });

  it('listEmployeeHistory: возвращает все строки сотрудника (открытые + закрытые)', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, employee_id: 7, schedule_id: SCHEDULE_ID, effective_from: '2026-04-26', effective_to: '2026-04-29' },
      { id: 'open-id', employee_id: 7, schedule_id: SCHEDULE_ID, effective_from: '2026-04-30', effective_to: null },
    ]);

    const req = makeReq({ params: { employeeId: '7' } });
    const res = makeRes();

    await scheduleController.listEmployeeHistory(req, res);

    expect(res.statusCode).toBe(200);
    const rows = (res.payload as { data: unknown[] }).data;
    expect(rows).toHaveLength(2);
  });

  const ASSIGN_P = 'cccccccc-3333-4333-a333-cccccccccccc';
  const ASSIGN_N = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

  const runDelete = async (assignmentId: string = ASSIGN_A) => {
    const req = makeReq({ params: { employeeId: '7', assignmentId } });
    const res = makeRes();
    await scheduleController.deleteEmployeeAssignment(req, res);
    return res;
  };
  const deleteCalls = () => pgExecute.mock.calls.filter(([sql]) =>
    typeof sql === 'string' && sql.toLowerCase().startsWith('delete from employee_schedule_assignments'));
  const updateCalls = () => pgExecute.mock.calls.filter(([sql]) =>
    typeof sql === 'string' && sql.toLowerCase().startsWith('update employee_schedule_assignments'));

  it('deleteEmployeeAssignment: удаляет строку по id и проверяет employee_id', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-10-05', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
    expect(deleteCalls()).toHaveLength(1);
    expect(deleteCalls()[0][1]).toEqual([ASSIGN_A, 7]);
    // Первая запись — продлевать некого, период уходит в базовый.
    expect(updateCalls()).toHaveLength(0);
    expect((res.payload as { data: unknown }).data).toEqual({ extended: null });
  });

  it('deleteEmployeeAssignment: открытая запись удалена → примыкающая предыдущая становится открытой (Ильясов)', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: '2026-10-04' },
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-10-05', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
    expect(deleteCalls()[0][1]).toEqual([ASSIGN_A, 7]);
    expect(updateCalls()).toHaveLength(1);
    const [, params] = updateCalls()[0] as [string, unknown[]];
    expect(params[0]).toBeNull();
    expect(params[2]).toBe(ASSIGN_P);
    expect((res.payload as { data: unknown }).data).toEqual({ extended: { id: ASSIGN_P, effective_to: null } });
  });

  it('deleteEmployeeAssignment: закрытая запись удалена → предыдущая продлевается до её конца, следующая не трогается', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-09-01', effective_to: '2026-09-30' },
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: '2026-10-31' },
      { id: ASSIGN_N, schedule_id: SCHEDULE_ID, effective_from: '2026-11-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
    expect(updateCalls()).toHaveLength(1);
    const [, params] = updateCalls()[0] as [string, unknown[]];
    expect(params[0]).toBe('2026-10-31');
    expect(params[2]).toBe(ASSIGN_P);
  });

  it('deleteEmployeeAssignment: между предыдущей и удаляемой разрыв → предыдущая не продлевается', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-06-01', effective_to: '2026-06-30' },
      { id: ASSIGN_A, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
    expect(deleteCalls()).toHaveLength(1);
    expect(updateCalls()).toHaveLength(0);
    expect((res.payload as { data: unknown }).data).toEqual({ extended: null });
  });

  it('deleteEmployeeAssignment: 404, если строка не принадлежит сотруднику', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_P, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);

    const res = await runDelete();

    expect(res.statusCode).toBe(404);
    expect(pgExecute).not.toHaveBeenCalled();
  });
});

describe('scheduleController.assignEmployee — коррекция даты на более раннюю', () => {
  const ASSIGN_X = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
  });

  it('ранняя дата того же графика двигает effective_from существующей записи in-place (без INSERT)', async () => {
    // Одна активная запись от 2026-05-01. Пользователь ставит более раннюю
    // дату 2026-03-01 тем же графиком → запись должна сдвинуться, а не
    // породить мёртвый отрезок + остаться со старой датой.
    pgQuery.mockResolvedValue([
      { id: ASSIGN_X, schedule_id: SCHEDULE_ID, effective_from: '2026-05-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_X, effective_from: '2026-03-01' });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-03-01' },
    });
    const res = makeRes();

    await scheduleController.assignEmployee(req, res);

    expect(res.statusCode).toBe(200);
    expect((res.payload as { data: { id: string } }).data.id).toBe(ASSIGN_X);

    // UPDATE сдвига effective_from существующей записи.
    const shift = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && /effective_from\s*=/i.test(sql)
      && Array.isArray(params)
      && (params as unknown[]).includes('2026-03-01')
      && (params as unknown[]).includes(ASSIGN_X));
    expect(shift).toBeTruthy();

    // Никакого INSERT мёртвого отрезка.
    const inserts = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().trimStart().startsWith('insert'));
    expect(inserts).toHaveLength(0);
  });

  // merge_into_next: false — единичный PUT с явным выбором «создать новый фрагмент».
  // Существующая открытая запись не трогается, INSERT нового фрагмента и UPDATE
  // effective_to у текущей открытой записи на день-перед-newFrom (через ветку 3,
  // если activeAtDate присутствует) — но в этом сценарии активной на newFrom нет:
  // newFrom < existing.effective_from. Ожидаем чистый INSERT + UPDATE effective_to
  // существующей записи закрывается на (newFrom - 1)? Нет — activeAtDate is null
  // (existing.effective_from > newFrom), nextAssignment exists, merge ветка
  // пропущена, activeAtDate condition false → сразу INSERT. UPDATE существующего
  // НЕ выполняется. effective_to новой записи = previousIsoDate(existing.from).
  it('одиночный PUT с merge_into_next=false: INSERT нового фрагмента, существующая запись не трогается', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_X, schedule_id: SCHEDULE_ID, effective_from: '2026-05-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    let insertCounter = 0;
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (sql.toLowerCase().trimStart().startsWith('insert into employee_schedule_assignments')) {
        insertCounter += 1;
        return { id: `new-${insertCounter}` };
      }
      return { id: 'fetched' };
    });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', merge_into_next: false },
    });
    const res = makeRes();

    await scheduleController.assignEmployee(req, res);

    expect(res.statusCode).toBe(200);

    // Должен быть ровно один INSERT.
    const inserts = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().trimStart().startsWith('insert into employee_schedule_assignments'));
    expect(inserts).toHaveLength(1);

    // Существующая запись ASSIGN_X не трогается — никаких UPDATE по её id.
    const updatedExisting = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && Array.isArray(params)
      && (params as unknown[]).includes(ASSIGN_X));
    expect(updatedExisting).toBeUndefined();
  });

  // merge_into_next: true (по умолчанию / явно) — старое поведение «коррекция
  // даты вступления»: UPDATE existing вместо INSERT.
  it('одиночный PUT с merge_into_next=true: сдвигает effective_from существующей записи (как раньше)', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_X, schedule_id: SCHEDULE_ID, effective_from: '2026-05-01', effective_to: null },
    ]);
    pgExecute.mockResolvedValue(1);
    pgQueryOne.mockResolvedValue({ id: ASSIGN_X, effective_from: '2026-03-01' });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', merge_into_next: true },
    });
    const res = makeRes();

    await scheduleController.assignEmployee(req, res);

    expect(res.statusCode).toBe(200);

    const shift = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && /effective_from\s*=/i.test(sql)
      && Array.isArray(params)
      && (params as unknown[]).includes('2026-03-01')
      && (params as unknown[]).includes(ASSIGN_X));
    expect(shift).toBeTruthy();

    const inserts = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().trimStart().startsWith('insert'));
    expect(inserts).toHaveLength(0);
  });

  // INSERT нарвался на UNIQUE(employee_id, effective_from) — стейл-строка с той
  // же датой. assignEmployeeSchedule должен поймать SQLSTATE 23505 и
  // controller отдать 409 с человекочитаемым текстом.
  it('UNIQUE-конфликт при INSERT → 409 с подсказкой про «Исправить назначение»', async () => {
    pgQuery.mockResolvedValue([]); // нет существующих записей в кэше rows
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (sql.toLowerCase().trimStart().startsWith('insert into employee_schedule_assignments')) {
        const err = new Error('duplicate key value violates unique constraint') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      return { id: 'fetched' };
    });

    const req = makeReq({
      params: { employeeId: '7' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-03-01', merge_into_next: false },
    });
    const res = makeRes();

    await scheduleController.assignEmployee(req, res);

    expect(res.statusCode).toBe(409);
    const text = (res.payload as { error: string }).error;
    expect(text).toContain('Исправить назначение');
  });

  it('массово по бригаде: ранняя дата того же графика двигает существующую запись, новым — INSERT', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) {
        return [{ id: BRIGADE_1, name: 'Бр. 1', kind: 'brigade' }];
      }
      if (lower.includes('from employees')) {
        return [{ id: 401 }, { id: 402 }];
      }
      if (lower.includes('from employee_schedule_assignments')) {
        // 402 уже на том же графике, но запись начинается позже выбранной даты.
        return [
          { id: 'existing-402', employee_id: 402, schedule_id: SCHEDULE_ID, effective_from: '2026-06-01', effective_to: null },
        ];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    let insertCounter = 0;
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (sql.toLowerCase().trimStart().startsWith('insert into employee_schedule_assignments')) {
        insertCounter += 1;
        return { id: `new-${insertCounter}` };
      }
      return { id: 'fetched' };
    });
    pgExecute.mockResolvedValue(1);

    const req = makeReq({
      body: {
        department_ids: [BRIGADE_1],
        action: 'assign',
        schedule_id: SCHEDULE_ID,
        effective_date: '2026-04-20',
      },
    });
    const res = makeRes();

    await scheduleController.bulkApplyToBrigades(req, res);

    expect(res.statusCode).toBe(200);
    const data = (res.payload as { data: Record<string, unknown> }).data;
    expect(data.employees_matched).toBe(2);
    expect(data.employees_updated).toBe(2);
    expect(data.employees_failed).toBe(0);

    // 402: сдвиг existing-402 на 2026-04-20 (без INSERT для него).
    const shift = pgExecute.mock.calls.find(([sql, params]) =>
      typeof sql === 'string'
      && sql.toLowerCase().includes('update employee_schedule_assignments')
      && /effective_from\s*=/i.test(sql)
      && Array.isArray(params)
      && (params as unknown[]).includes('2026-04-20')
      && (params as unknown[]).includes('existing-402'));
    expect(shift).toBeTruthy();

    // 401: новый сотрудник → ровно один INSERT.
    const inserts = pgQueryOne.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.toLowerCase().trimStart().startsWith('insert into employee_schedule_assignments'));
    expect(inserts).toHaveLength(1);
  });
});

describe('scheduleController.archive', () => {
  const ARCHIVED_AT = '2026-10-08T08:00:00.000Z';

  const templateArchives = () => pgExecute.mock.calls.filter(([sql]) =>
    typeof sql === 'string' && sql.trimStart().toLowerCase().startsWith('update work_schedules'));
  const templateDeletes = () => pgExecute.mock.calls.filter(([sql]) =>
    typeof sql === 'string' && sql.toLowerCase().includes('delete from work_schedules'));
  const templateEmits = () => emitDomainChangeMock.mock.calls.filter(([input]) =>
    (input as { payload?: { action?: string } }).payload?.action === 'template_archive');

  // Шаблон (FOR UPDATE) приходит через queryOne, блокеры и объекты — через query.
  const mockSelects = (opts: {
    template?: { is_default: boolean; archived_at: string | null } | null;
    blockerNames?: (string | null)[];
    objectAssigned?: boolean;
  }) => {
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM work_schedules') && sql.includes('FOR UPDATE')) {
        return opts.template === undefined ? { is_default: false, archived_at: null } : opts.template;
      }
      return null;
    });
    pgQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('employee_schedule_assignments')) {
        return (opts.blockerNames ?? []).map(full_name => ({ full_name }));
      }
      if (sql.includes('object_schedule_assignments')) {
        return [{ assigned: opts.objectAssigned ?? false }];
      }
      return [];
    });
  };

  const archive = async () => {
    const res = makeRes();
    await scheduleController.archive(makeReq({ params: { id: SCHEDULE_ID } }), res);
    return res;
  };

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    emitDomainChangeMock.mockReset();
    installDefaultTx();
  });

  it('нет действующих назначений → архив (UPDATE, не DELETE), событие один раз', async () => {
    mockSelects({});
    pgExecute.mockResolvedValue(1);

    const res = await archive();

    expect(res.statusCode).toBe(200);
    expect(templateArchives()).toHaveLength(1);
    expect(templateDeletes()).toHaveLength(0);
    expect(templateEmits()).toHaveLength(1);
  });

  it('UPDATE ставит archived_at и повторяет обе проверки на сегодня (МСК), fail-closed по статусу', async () => {
    mockSelects({});
    pgExecute.mockResolvedValue(1);

    await archive();

    const blockersSelect = pgQuery.mock.calls.find(([sql]) =>
      typeof sql === 'string' && sql.includes('employee_schedule_assignments'));
    expect(blockersSelect?.[0]).toContain("IS DISTINCT FROM 'fired'");
    expect(blockersSelect?.[0]).toContain('a.effective_to >= $2');

    const [updateSql, updateParams] = templateArchives()[0];
    expect(updateSql).toContain('archived_at = now()');
    expect(updateSql).toContain('archived_at IS NULL');
    expect(updateSql).toContain('is_default = false');
    expect(updateSql.match(/NOT EXISTS/g)).toHaveLength(2);
    expect(updateSql).toContain("IS DISTINCT FROM 'fired'");
    expect(updateSql).toContain('object_schedule_assignments');
    expect(updateParams).toEqual([SCHEDULE_ID, expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)]);
  });

  it('действует у работающих → 409 с ФИО, без архива и события', async () => {
    mockSelects({ blockerNames: ['Иванов Иван Иванович', 'Петров Пётр'] });

    const res = await archive();

    expect(res.statusCode).toBe(409);
    expect((res.payload as { error: string }).error)
      .toBe('График назначен сотрудникам: Иванов И. И., Петров П. — в архив нельзя');
    expect(templateArchives()).toHaveLength(0);
    expect(templateEmits()).toHaveLength(0);
  });

  it('6 работающих → ровно 5 ФИО и «и ещё»', async () => {
    mockSelects({ blockerNames: ['Агеев А А', 'Белов Б Б', 'Волков В В', 'Гусев Г Г', 'Дёмин Д Д', 'Ершов Е Е'] });

    const res = await archive();

    expect(res.statusCode).toBe(409);
    expect((res.payload as { error: string }).error)
      .toBe('График назначен сотрудникам: Агеев А. А., Белов Б. Б., Волков В. В., Гусев Г. Г., Дёмин Д. Д. и ещё — в архив нельзя');
    expect(templateArchives()).toHaveLength(0);
  });

  it('назначение без карточки сотрудника тоже блокирует', async () => {
    mockSelects({ blockerNames: [null] });

    const res = await archive();

    expect(res.statusCode).toBe(409);
    expect((res.payload as { error: string }).error).toBe('График назначен сотрудникам, в архив нельзя');
    expect(templateArchives()).toHaveLength(0);
  });

  it('действует у объекта → 409, без архива', async () => {
    mockSelects({ objectAssigned: true });

    const res = await archive();

    expect(res.statusCode).toBe(409);
    expect((res.payload as { error: string }).error).toBe('График назначен объектам, в архив нельзя');
    expect(templateArchives()).toHaveLength(0);
  });

  it('график по умолчанию → 409, отсутствующий → 404, уже в архиве → 200 без UPDATE', async () => {
    mockSelects({ template: { is_default: true, archived_at: null } });
    expect((await archive()).statusCode).toBe(409);

    mockSelects({ template: null });
    expect((await archive()).statusCode).toBe(404);

    mockSelects({ template: { is_default: false, archived_at: ARCHIVED_AT } });
    expect((await archive()).statusCode).toBe(200);

    expect(templateArchives()).toHaveLength(0);
  });

  it('UPDATE ничего не изменил (гонка) → 409 без события', async () => {
    mockSelects({});
    pgExecute.mockResolvedValue(0);

    const res = await archive();

    expect(res.statusCode).toBe(409);
    expect(templateArchives()).toHaveLength(1);
    expect(templateEmits()).toHaveLength(0);
  });

  it('журнал: архив — одна запись с именем; уже в архиве и отказ — без записи', async () => {
    templateAuditMock.logScheduleTemplateArchived.mockClear();
    mockSelects({ template: { is_default: false, archived_at: null, name: 'Студент' } as never });
    pgExecute.mockResolvedValue(1);
    await archive();
    expect(templateAuditMock.logScheduleTemplateArchived).toHaveBeenCalledTimes(1);
    expect(templateAuditMock.logScheduleTemplateArchived.mock.calls[0]).toEqual([
      expect.anything(), expect.anything(), { id: SCHEDULE_ID, name: 'Студент' },
    ]);

    mockSelects({ template: { is_default: false, archived_at: ARCHIVED_AT } });
    await archive();
    mockSelects({ blockerNames: ['Иванов И И'] });
    await archive();
    expect(templateAuditMock.logScheduleTemplateArchived).toHaveBeenCalledTimes(1);
  });
});

describe('шаблон «По датам» (миграция 418) и журнал правок', () => {
  const BASE = {
    name: 'Студент',
    schedule_type: 'office',
    work_start: '09:00',
    work_end: '13:00',
    lunch_minutes: 0,
    work_days: [1, 2, 3, 4, 5],
  };
  const before = {
    id: SCHEDULE_ID, archived_at: null, work_start: '09:00:00', work_end: '13:00:00', lunch_minutes: 0,
    day_overrides: null, pattern_type: 'cycle', date_days: null, name: 'Студент',
  };

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    templateAuditMock.logScheduleTemplateCreated.mockClear();
    templateAuditMock.logScheduleTemplateUpdated.mockClear();
    pgQuery.mockResolvedValue([]);
  });

  const inserts = () => pgQueryOne.mock.calls.filter(([sql]) =>
    typeof sql === 'string' && sql.trimStart().toLowerCase().startsWith('insert into work_schedules'));

  it('создание: несуществующая дата → 400 без записи', async () => {
    const res = makeRes();
    await scheduleController.create(makeReq({
      body: { ...BASE, pattern_type: 'dates', date_days: { '2026-02-30': {} } },
    }), res);
    expect(res.statusCode).toBe(400);
    expect(inserts()).toHaveLength(0);
  });

  it('создание «По датам» без дат → 400', async () => {
    const res = makeRes();
    await scheduleController.create(makeReq({ body: { ...BASE, pattern_type: 'dates' } }), res);
    expect(res.statusCode).toBe(400);
  });

  it('создание: даты по порядку, значения пустые, запись в журнал в той же транзакции', async () => {
    pgQueryOne.mockImplementation(async (sql: string) =>
      (sql.trimStart().toLowerCase().startsWith('insert') ? { id: SCHEDULE_ID, name: 'Студент' } : null));
    const res = makeRes();
    await scheduleController.create(makeReq({
      body: { ...BASE, pattern_type: 'dates', date_days: { '2026-11-03': { work_hours: 9 }, '2026-11-02': {} } },
    }), res);

    expect(res.statusCode).toBe(201);
    const [sql, params] = inserts()[0];
    const cols = String(sql).match(/\(([^)]*)\) VALUES/)?.[1].split(', ') ?? [];
    expect(JSON.parse(String((params as unknown[])[cols.indexOf('date_days')])))
      .toEqual({ '2026-11-02': {}, '2026-11-03': {} });
    expect(Object.keys(JSON.parse(String((params as unknown[])[cols.indexOf('date_days')])))).toEqual(['2026-11-02', '2026-11-03']);
    expect(pgTx).toHaveBeenCalledTimes(1);
    expect(templateAuditMock.logScheduleTemplateCreated).toHaveBeenCalledTimes(1);
  });

  it('правка: перевод в «По датам» без дат — пустой набор, не NULL; журнал получает до и после', async () => {
    pgQueryOne.mockImplementation(async (sql: string) => (sql.includes('FOR UPDATE') ? before : null));
    const updated = { ...before, pattern_type: 'dates', date_days: {} };
    pgExecute.mockResolvedValue(1);
    const tx = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (/FOR UPDATE/.test(sql)) return { rows: [before], rowCount: 1 };
        if (/^\s*UPDATE work_schedules/i.test(sql)) return { rows: [updated], rowCount: 1, params };
        return { rows: [], rowCount: 0 };
      }),
    };
    pgTx.mockImplementation(async (fn: (client: unknown) => unknown) => fn(tx));

    const res = makeRes();
    await scheduleController.update(makeReq({ params: { id: SCHEDULE_ID }, body: { pattern_type: 'dates' } }), res);

    expect(res.statusCode).toBe(200);
    const updateCall = tx.query.mock.calls.find(([sql]) => /^\s*UPDATE work_schedules/i.test(String(sql)));
    const setCols = String(updateCall?.[0]).match(/SET (.*) WHERE/)?.[1].split(', ').map(part => part.split(' = ')[0]) ?? [];
    expect((updateCall?.[1] as unknown[])[setCols.indexOf('date_days')]).toBe('{}');
    expect(templateAuditMock.logScheduleTemplateUpdated).toHaveBeenCalledWith(tx, expect.anything(), before, updated);
  });
});

describe('архивный шаблон не назначается и не правится', () => {
  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
    pgQueryOne.mockImplementation(async (sql: string) =>
      (sql.includes('FROM work_schedules') ? { archived_at: '2026-10-08T08:00:00.000Z' } : null));
    pgQuery.mockResolvedValue([]);
  });

  const writes = () => [...pgExecute.mock.calls, ...pgQueryOne.mock.calls].filter(([sql]) =>
    typeof sql === 'string' && /^\s*(insert|update)/i.test(sql));

  it('сотруднику → 409', async () => {
    const res = makeRes();
    await scheduleController.assignEmployee(makeReq({
      params: { employeeId: '7' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-10-08' },
    }), res);

    expect(res.statusCode).toBe(409);
    expect((res.payload as { error: string }).error).toBe('График в архиве, выберите другой');
    expect(writes()).toHaveLength(0);
  });

  it('объекту → 409', async () => {
    const res = makeRes();
    await scheduleController.assignObject(makeReq({
      params: { objectId: BRIGADE_1 },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-10-08' },
    }), res);

    expect(res.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  it('по бригадам → 409 до перебора сотрудников', async () => {
    pgQuery.mockImplementation(async (sql: string) =>
      (sql.toLowerCase().includes('from org_departments') ? [{ id: BRIGADE_1, name: 'Бр.', kind: 'brigade' }] : []));

    const res = makeRes();
    await scheduleController.bulkApplyToBrigades(makeReq({
      body: { department_ids: [BRIGADE_1], action: 'assign', schedule_id: SCHEDULE_ID, effective_date: '2026-10-08' },
    }), res);

    expect(res.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  it('правка шаблона → 409', async () => {
    const res = makeRes();
    await scheduleController.update(makeReq({ params: { id: SCHEDULE_ID }, body: { name: 'Новое имя' } }), res);

    expect(res.statusCode).toBe(409);
    expect(writes()).toHaveLength(0);
  });
});

describe('след смены графика сотрудника (runWithScheduleAudit)', () => {
  type AuditInput = {
    employeeId: number;
    operation: string;
    date: string | null | ((before: { id: string; effective_from: string }[]) => string | null);
    assignmentId?: string;
    brigadeNames?: string[];
  };
  const auditInputs = (): AuditInput[] => runWithScheduleAuditMock.mock.calls.map(call => call[2] as AuditInput);
  const ASSIGN_T = 'dddddddd-4444-4444-8444-dddddddddddd';

  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset().mockResolvedValue(1);
    pgTx.mockReset();
    installDefaultTx();
    mockedState.scope = 'all';
    runWithScheduleAuditMock.mockClear();
    pgQueryOne.mockImplementation(async (sql: string) => (
      sql.toLowerCase().trimStart().startsWith('insert') ? { id: 'new-1' } : { id: 'fetched' }
    ));
  });

  it('назначение: операция assign на дату вступления, тем же клиентом транзакции', async () => {
    pgQuery.mockResolvedValue([]);
    const res = makeRes();
    await scheduleController.assignEmployee(makeReq({
      params: { employeeId: '445' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-10-01' },
    }), res);

    expect(res.statusCode).toBe(200);
    expect(auditInputs()).toEqual([{ employeeId: 445, operation: 'assign', date: '2026-10-01' }]);
    expect(runWithScheduleAuditMock.mock.calls[0][0]).toBeTruthy();
    expect((runWithScheduleAuditMock.mock.calls[0][1] as AuthenticatedRequest).user.id).toBe('user-1');
  });

  it('исправление дат: дата — новая effective_from, а при правке одного якоря — начало записи', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_T, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: null },
    ]);
    await scheduleController.fixEmployeeAssignment(makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_T, effective_from: '2026-09-15' },
    }), makeRes());
    await scheduleController.fixEmployeeAssignment(makeReq({
      params: { employeeId: '7' },
      body: { assignment_id: ASSIGN_T, anchor_date: '2026-10-05' },
    }), makeRes());

    const [byDate, byAnchor] = auditInputs();
    const before = [{ id: ASSIGN_T, effective_from: '2026-10-01' }];
    expect(byDate).toMatchObject({ employeeId: 7, operation: 'fix', assignmentId: ASSIGN_T });
    expect(typeof byDate.date === 'function' && byDate.date(before)).toBe('2026-09-15');
    expect(typeof byAnchor.date === 'function' && byAnchor.date(before)).toBe('2026-10-01');
  });

  it('удаление записи: дата — начало удаляемой записи; чужая запись — 404', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_T, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: null },
    ]);
    const res = makeRes();
    await scheduleController.deleteEmployeeAssignment(makeReq({ params: { employeeId: '445', assignmentId: ASSIGN_T } }), res);

    expect(res.statusCode).toBe(200);
    const [input] = auditInputs();
    expect(input).toMatchObject({ employeeId: 445, operation: 'delete', assignmentId: ASSIGN_T });
    expect(typeof input.date === 'function' && input.date([{ id: ASSIGN_T, effective_from: '2026-10-01' }])).toBe('2026-10-01');
    expect(typeof input.date === 'function' && input.date([])).toBeNull();
  });

  it('снятие персонального графика: операция remove на дату из запроса', async () => {
    pgQuery.mockResolvedValue([
      { id: ASSIGN_T, schedule_id: SCHEDULE_ID, effective_from: '2026-10-01', effective_to: null },
    ]);
    const res = makeRes();
    await scheduleController.removeEmployeeAssignment(makeReq({
      params: { employeeId: '445' },
      query: { effective_to: '2026-11-01' },
    }), res);

    expect(res.statusCode).toBe(200);
    expect(auditInputs()).toEqual([{ employeeId: 445, operation: 'remove', date: '2026-11-01' }]);
  });

  it('по бригадам: след на каждого сотрудника с названием бригады', async () => {
    pgQuery.mockImplementation(async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from org_departments')) return [{ id: BRIGADE_1, name: 'Бр. Монолит', kind: 'brigade' }];
      if (lower.includes('from employees')) return [{ id: 101 }, { id: 102 }];
      return [];
    });
    const res = makeRes();
    await scheduleController.bulkApplyToBrigades(makeReq({
      body: { department_ids: [BRIGADE_1], action: 'assign', schedule_id: SCHEDULE_ID, effective_date: '2026-10-01' },
    }), res);

    expect(res.statusCode).toBe(200);
    expect(auditInputs()).toEqual([
      { employeeId: 101, operation: 'brigade_assign', date: '2026-10-01', brigadeNames: ['Бр. Монолит'] },
      { employeeId: 102, operation: 'brigade_assign', date: '2026-10-01', brigadeNames: ['Бр. Монолит'] },
    ]);
  });

  it('след не записался → 500, смена не подтверждается', async () => {
    pgQuery.mockResolvedValue([]);
    runWithScheduleAuditMock.mockImplementationOnce(async (_c, _r, _i, run) => {
      await run();
      throw new Error('audit insert failed');
    });
    const res = makeRes();
    await scheduleController.assignEmployee(makeReq({
      params: { employeeId: '445' },
      body: { schedule_id: SCHEDULE_ID, effective_from: '2026-10-01' },
    }), res);

    expect(res.statusCode).toBe(500);
    expect(res.payload).toMatchObject({ success: false });
  });
});
