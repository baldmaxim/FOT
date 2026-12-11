import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';
import type { IPresenceByObjectResponse, IPresenceObjectBucket } from '../services/skud-presence-by-object.service.js';

/**
 * Экран «Сотрудники на объектах» по единой политике (миграция 409): персональная галочка — только её объекты целиком,
 * без «своих людей» на других объектах (в скоупе сотрудников всегда есть сам пользователь); экран по роли — прежняя
 * логика 1:1, объекты галочки — целиком поверх, без задвоения людей и счётчиков.
 */

const h = vi.hoisted(() => ({
  objectScope: { is_unrestricted: false, object_ids: [] as string[] },
  roleView: false,
  allObjects: false,
  grant: { granted: false, objectIds: [] as string[] },
  employeeIds: new Set<number>() as Set<number> | 'all',
  viewScope: false,
  getPresenceByObject: vi.fn(),
}));

vi.mock('../services/employee-skud-object-access.service.js', () => ({
  resolveAccessibleObjectIdsForRequest: vi.fn(async () => h.objectScope),
}));
vi.mock('../services/read-scope-grants.service.js', () => ({
  hasBasePresencePageAccess: vi.fn(async () => h.roleView),
  hasPresenceAllObjectsGrant: vi.fn(async () => h.roleView && h.allObjects),
}));
vi.mock('../services/presence-view-grant.service.js', () => ({
  getRequestPresenceViewGrant: vi.fn(async () => h.grant),
}));
vi.mock('../services/data-scope.service.js', () => ({
  resolveAccessibleEmployeeIds: vi.fn(async () => h.employeeIds),
  hasObjectViewScope: vi.fn(async () => h.viewScope),
}));
vi.mock('../services/skud-presence-by-object.service.js', async () => {
  const actual = await vi.importActual<typeof import('../services/skud-presence-by-object.service.js')>(
    '../services/skud-presence-by-object.service.js',
  );
  return { ...actual, getPresenceByObject: h.getPresenceByObject };
});

const { skudPresenceByObjectController } = await import('./skud-presence-by-object.controller.js');
const { resolvePresenceViewFingerprint } = await import('../services/presence-view-policy.service.js');

const SELF = 441;

const employee = (id: number) => ({
  employee_id: id,
  full_name: `Сотрудник ${id}`,
  position_name: null,
  department_name: null,
  first_entry: '07:00:00',
  last_access_point: null,
  since: null,
  is_unsynced: false,
});

const bucket = (objectId: string, ids: number[]): IPresenceObjectBucket => ({
  object_id: objectId,
  object_name: objectId === 'alia' ? 'ЖК Alia' : 'Другой объект',
  has_map: false,
  online_count: ids.length,
  companies: [{ company_id: 'c1', company_name: 'СУ-10', online_count: ids.length, employees: ids.map(employee) }],
});

const ALL: IPresenceByObjectResponse = {
  generated_at: '2026-12-10T10:00:00.000Z',
  total_online: 4,
  buckets: [bucket('alia', [100, 101]), bucket('other', [SELF, 102])],
};

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null as unknown,
    status: vi.fn((code: number) => { res.statusCode = code; return res; }),
    json: vi.fn((body: unknown) => { res.body = body; return res; }),
  };
  return res;
};

const makeReq = (): AuthenticatedRequest => ({
  user: { id: 'u-247', role_code: 'office', is_admin: false, employee_id: SELF },
  query: {},
  params: {},
  body: {},
}) as unknown as AuthenticatedRequest;

type IData = IPresenceByObjectResponse & { is_unrestricted: boolean; assigned_object_ids: string[] };

const load = async (): Promise<IData> => {
  const res = makeRes();
  await skudPresenceByObjectController.getPresenceByObject(makeReq(), res as unknown as Response);
  expect(res.statusCode).toBe(200);
  return (res.body as { data: IData }).data;
};

const summary = (data: IData) => data.buckets.map(b => ({
  object_id: b.object_id,
  online_count: b.online_count,
  ids: b.companies.flatMap(c => c.employees.map(e => e.employee_id)),
  is_partial: b.is_partial ?? false,
}));

beforeEach(() => {
  h.objectScope = { is_unrestricted: false, object_ids: [] };
  h.roleView = false;
  h.allObjects = false;
  h.grant = { granted: false, objectIds: [] };
  h.employeeIds = new Set([SELF]);
  h.viewScope = false;
  h.getPresenceByObject.mockReset().mockImplementation(async ({ allowedObjectIds }: { allowedObjectIds: string[] | 'all' }) => {
    if (allowedObjectIds === 'all') return ALL;
    const allowed = new Set(allowedObjectIds);
    const buckets = ALL.buckets.filter(b => b.object_id !== null && allowed.has(b.object_id));
    return { ...ALL, buckets, total_online: buckets.reduce((sum, b) => sum + b.online_count, 0) };
  });
});

describe('персональная галочка (экрана по роли нет)', () => {
  it('ЖК Alia — только он целиком; объект, где отметился сам, не появляется', async () => {
    h.grant = { granted: true, objectIds: ['alia'] };
    const data = await load();
    expect(summary(data)).toEqual([{ object_id: 'alia', online_count: 2, ids: [100, 101], is_partial: false }]);
    expect(data).toMatchObject({ scope_mode: 'object', is_unrestricted: false, assigned_object_ids: ['alia'], total_online: 2 });
    expect(h.getPresenceByObject).not.toHaveBeenCalledWith({ allowedObjectIds: 'all' });
  });

  it('галочка без объектов — пусто, без запасного перехода к своим людям', async () => {
    h.grant = { granted: true, objectIds: [] };
    const data = await load();
    expect(data.buckets).toEqual([]);
    expect(data).toMatchObject({ scope_mode: 'object', is_unrestricted: false, assigned_object_ids: [] });
    expect(h.getPresenceByObject).toHaveBeenCalledWith({ allowedObjectIds: [] });
  });

  it('«Все объекты» роли без экрана по роли галочка не включает', async () => {
    h.allObjects = true;
    h.grant = { granted: true, objectIds: ['alia'] };
    const data = await load();
    expect(data.is_unrestricted).toBe(false);
    expect(summary(data).map(b => b.object_id)).toEqual(['alia']);
  });

  it('ни роли, ни галочки — пусто', async () => {
    const data = await load();
    expect(data.buckets).toEqual([]);
    expect(data.assigned_object_ids).toEqual([]);
  });
});

describe('экран по роли', () => {
  it('без галочки — прежний union: назначенный объект + свои люди на другом объекте (is_partial)', async () => {
    h.roleView = true;
    h.objectScope = { is_unrestricted: false, object_ids: ['alia'] };
    const data = await load();
    expect(data.scope_mode).toBe('object_employee');
    expect(summary(data)).toEqual([
      { object_id: 'alia', online_count: 2, ids: [100, 101], is_partial: false },
      { object_id: 'other', online_count: 1, ids: [SELF], is_partial: true },
    ]);
    expect(data.assigned_object_ids).toEqual(['alia']);
  });

  it('объект галочки, видный частично, — целиком, без задвоения людей и счётчиков', async () => {
    h.roleView = true;
    h.employeeIds = new Set([102]);
    h.grant = { granted: true, objectIds: ['other'] };
    const data = await load();
    expect(summary(data)).toEqual([{ object_id: 'other', online_count: 2, ids: [SELF, 102], is_partial: false }]);
    expect(data).toMatchObject({ scope_mode: 'object_employee', total_online: 2, assigned_object_ids: ['other'] });
  });

  it('объект галочки из «Объектов» под view-отделами — целиком', async () => {
    h.roleView = true;
    h.objectScope = { is_unrestricted: false, object_ids: ['alia'] };
    h.employeeIds = new Set([100]);
    h.viewScope = true;
    h.grant = { granted: true, objectIds: ['alia'] };
    const data = await load();
    expect(summary(data)).toEqual([{ object_id: 'alia', online_count: 2, ids: [100, 101], is_partial: false }]);
    expect(data.assigned_object_ids).toEqual(['alia']);
  });

  it('объект галочки, которого не было, — добавлен целиком, прежние объекты как были', async () => {
    h.roleView = true;
    h.objectScope = { is_unrestricted: false, object_ids: ['alia'] };
    h.employeeIds = new Set([100]);
    h.viewScope = true;
    h.grant = { granted: true, objectIds: ['other'] };
    const data = await load();
    expect(summary(data)).toEqual([
      { object_id: 'other', online_count: 2, ids: [SELF, 102], is_partial: false },
      { object_id: 'alia', online_count: 1, ids: [100], is_partial: false },
    ]);
    expect(data.total_online).toBe(3);
    expect(data.assigned_object_ids).toEqual(['alia', 'other']);
  });

  it('«Все объекты» по роли — все, галочка не сужает', async () => {
    h.roleView = true;
    h.allObjects = true;
    h.grant = { granted: true, objectIds: ['alia'] };
    const data = await load();
    expect(data).toMatchObject({ scope_mode: 'all', is_unrestricted: true, assigned_object_ids: [] });
    expect(data.buckets).toHaveLength(2);
  });

  it('админ / тех-учётка — все', async () => {
    h.objectScope = { is_unrestricted: true, object_ids: [] };
    const data = await load();
    expect(data).toMatchObject({ scope_mode: 'all', is_unrestricted: true });
  });
});

describe('отпечаток скоупа — ключ кэша ответа', () => {
  const fingerprint = () => resolvePresenceViewFingerprint(makeReq());

  it('смена объектов галочки и снятие галочки меняют ключ', async () => {
    h.grant = { granted: true, objectIds: ['alia'] };
    const alia = await fingerprint();
    h.grant = { granted: true, objectIds: ['alia', 'other'] };
    const both = await fingerprint();
    h.grant = { granted: true, objectIds: [] };
    const empty = await fingerprint();
    h.grant = { granted: false, objectIds: [] };
    const none = await fingerprint();
    expect(new Set([alia, both, empty, none]).size).toBe(4);
  });

  it('экран по роли: «Объекты», люди, view-отделы и галочка — в ключе', async () => {
    h.roleView = true;
    const base = await fingerprint();
    h.objectScope = { is_unrestricted: false, object_ids: ['alia'] };
    const withObject = await fingerprint();
    h.employeeIds = new Set([SELF, 102]);
    const withPeople = await fingerprint();
    h.viewScope = true;
    const withView = await fingerprint();
    h.grant = { granted: true, objectIds: ['other'] };
    const withGrant = await fingerprint();
    expect(new Set([base, withObject, withPeople, withView, withGrant]).size).toBe(5);
  });

  it('одинаковый скоуп — одинаковый ключ (порядок объектов не важен)', async () => {
    h.grant = { granted: true, objectIds: ['other', 'alia'] };
    const a = await fingerprint();
    h.grant = { granted: true, objectIds: ['alia', 'other'] };
    expect(await fingerprint()).toBe(a);
  });
});
