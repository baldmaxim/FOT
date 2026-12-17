import { beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery, snapshotByVersion, periodsBulk } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  snapshotByVersion: new Map<number, Array<{ department_id: string | null }>>(),
  periodsBulk: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: pgQuery }));
vi.mock('./timesheet-employee-periods.service.js', () => ({ listEmployeeDepartmentPeriodsBulk: periodsBulk }));

import { resolveTimesheetOrganization } from './public-timesheet-organization.js';

// Корни компаний — те же id, что в employees-export.service (по ним placer решает СУ-10 / СМ).
const ROOT = '00000000-0000-0000-0000-000000000001';
const SU10 = '2cd8a403-6454-408b-9c2b-8a2db65c7511';
const SM = '6c4a3726-4ba9-4550-9978-c5ff50e4f77b';
const OTHER = '00000000-0000-0000-0000-000000000002';
const SU10_SITE = '00000000-0000-0000-0000-000000000010';
const SU10_BRIGADE = '00000000-0000-0000-0000-000000000011';
const SM_GARAGE = '00000000-0000-0000-0000-000000000020';
const OTHER_DEPT = '00000000-0000-0000-0000-000000000030';

const DEPARTMENTS = [
  { id: ROOT, parent_id: null, name: 'Объект', kind: 'object' },
  { id: SU10, parent_id: ROOT, name: 'СУ-10', kind: 'department' },
  { id: SM, parent_id: ROOT, name: 'Служба механизации', kind: 'department' },
  { id: OTHER, parent_id: ROOT, name: 'Прочие', kind: 'department' },
  { id: SU10_SITE, parent_id: SU10, name: 'ЛИНИЯ', kind: 'department' },
  { id: SU10_BRIGADE, parent_id: SU10_SITE, name: 'бр.Тестов', kind: 'brigade' },
  { id: SM_GARAGE, parent_id: SM, name: 'Гараж', kind: 'department' },
  { id: OTHER_DEPT, parent_id: OTHER, name: 'Сторонние', kind: 'department' },
];

const SU10_ORG = { code: 'su10', inn: '7736255508', name: 'СУ-10' };
const SM_ORG = { code: 'sm', inn: '7705794997', name: 'Служба механизации' };

const departmentPayload = (departmentId: string) => ({
  approval: { id: 1, scope: { kind: 'department', department_id: departmentId, manager_employee_id: null } },
  employees: [{ identity: { employee_id: 7 } }],
});
const personalPayload = () => ({
  approval: {
    id: 2, start_date: '2026-06-01', end_date: '2026-06-15',
    scope: { kind: 'personal', department_id: null, manager_employee_id: 46 },
  },
  employees: [{ identity: { employee_id: 7 } }, { identity: { employee_id: 8 } }],
});
const period = (departmentId: string | null) => ({ org_department_id: departmentId, changedDuringPeriod: false, usedSnapshotFallback: false });

beforeEach(() => {
  vi.clearAllMocks();
  snapshotByVersion.clear();
  periodsBulk.mockResolvedValue(new Map());
  pgQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM org_departments')) return DEPARTMENTS;
    if (sql.includes('timesheet_version_managers')) return snapshotByVersion.get(Number(params[0])) ?? [];
    throw new Error(`unexpected SQL: ${sql}`);
  });
});

describe('resolveTimesheetOrganization', () => {
  it('подача отдела СУ-10 (в том числе бригада внутри) — su10', async () => {
    expect(await resolveTimesheetOrganization(100, departmentPayload(SU10_SITE))).toEqual(SU10_ORG);
    expect(await resolveTimesheetOrganization(100, departmentPayload(SU10_BRIGADE))).toEqual(SU10_ORG);
  });

  it('подача отдела Службы механизации — sm', async () => {
    expect(await resolveTimesheetOrganization(100, departmentPayload(SM_GARAGE))).toEqual(SM_ORG);
  });

  it('отдел вне обеих организаций или неизвестный — null', async () => {
    expect(await resolveTimesheetOrganization(100, departmentPayload(OTHER_DEPT))).toBeNull();
    expect(await resolveTimesheetOrganization(100, departmentPayload('00000000-0000-0000-0000-0000000000ff'))).toBeNull();
  });

  it('подача отдела — снимок руководителей не читается', async () => {
    await resolveTimesheetOrganization(100, departmentPayload(SM_GARAGE));
    expect(pgQuery.mock.calls.some(([sql]) => String(sql).includes('timesheet_version_managers'))).toBe(false);
  });

  it('личная подача — по отделам сотрудников из снимка своей редакции', async () => {
    snapshotByVersion.set(200, [{ department_id: SU10_SITE }, { department_id: SU10_BRIGADE }, { department_id: null }]);
    snapshotByVersion.set(201, [{ department_id: SM_GARAGE }]);
    expect(await resolveTimesheetOrganization(200, personalPayload())).toEqual(SU10_ORG);
    expect(await resolveTimesheetOrganization(201, personalPayload())).toEqual(SM_ORG);
  });

  it('личная подача со снимком — периоды отделов не читаются', async () => {
    snapshotByVersion.set(200, [{ department_id: SM_GARAGE }]);
    await resolveTimesheetOrganization(200, personalPayload());
    expect(periodsBulk).not.toHaveBeenCalled();
  });

  it('редакция без снимка (или без отделов в нём) — отделы сотрудников за период подачи', async () => {
    periodsBulk.mockResolvedValueOnce(new Map([[7, period(SM_GARAGE)], [8, period(null)]]));
    expect(await resolveTimesheetOrganization(400, personalPayload())).toEqual(SM_ORG);
    expect(periodsBulk).toHaveBeenLastCalledWith([7, 8], '2026-06-01', '2026-06-15');

    snapshotByVersion.set(401, [{ department_id: null }]);
    periodsBulk.mockResolvedValueOnce(new Map([[7, period(SU10_BRIGADE)]]));
    expect(await resolveTimesheetOrganization(401, personalPayload())).toEqual(SU10_ORG);
  });

  it('личная подача: сотрудники в разных организациях или отделы не найти — null', async () => {
    snapshotByVersion.set(300, [{ department_id: SU10_SITE }, { department_id: SM_GARAGE }]);
    expect(await resolveTimesheetOrganization(300, personalPayload())).toBeNull();

    periodsBulk.mockResolvedValueOnce(new Map([[7, period(SU10_SITE)], [8, period(SM_GARAGE)]]));
    expect(await resolveTimesheetOrganization(301, personalPayload())).toBeNull();

    periodsBulk.mockResolvedValueOnce(new Map([[7, period(null)]]));
    expect(await resolveTimesheetOrganization(302, personalPayload())).toBeNull();

    // Без дат периода запасной путь не запускается.
    const noDates = { ...personalPayload(), approval: { id: 2, scope: { kind: 'personal', department_id: null } } };
    expect(await resolveTimesheetOrganization(303, noDates)).toBeNull();
    expect(periodsBulk).toHaveBeenCalledTimes(2);
  });

  it('payload не меняется', async () => {
    const payload = departmentPayload(SU10_SITE);
    const before = JSON.stringify(payload);
    await resolveTimesheetOrganization(100, payload);
    expect(JSON.stringify(payload)).toBe(before);
  });
});
