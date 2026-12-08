import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery } = vi.hoisted(() => ({ pgQuery: vi.fn() }));
vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

const presenceMock = vi.hoisted(() => vi.fn());
vi.mock('./skud-presence.service.js', () => ({
  getPresence: presenceMock,
  invalidatePresenceCache: vi.fn(),
}));

const travelMock = vi.hoisted(() => vi.fn());
vi.mock('./skud-travel.service.js', () => ({
  listTravelObjects: travelMock,
}));

const companyResolveMock = vi.hoisted(() => vi.fn());
const internalPointsMock = vi.hoisted(() => vi.fn());
vi.mock('./skud-shared.service.js', () => ({
  getCompanyResolveIndex: companyResolveMock,
  getInternalAccessPoints: internalPointsMock,
}));

const sigurResolveMock = vi.hoisted(() => vi.fn());
const sigurResolveByIdMock = vi.hoisted(() => vi.fn());
vi.mock('./sigur-presence-resolver.service.js', () => ({
  resolveSigurEmployeesByNames: sigurResolveMock,
  resolveSigurEmployeesByIds: sigurResolveByIdMock,
  invalidateSigurPresenceResolverCache: vi.fn(),
  normalizeMatchName: (s: string) => s.toLowerCase().trim().replace(/\s+/g, ' ').replace(/ё/g, 'е'),
}));

import {
  getPresenceByObject,
  filterPresenceByEmployeeIds,
  mergePresenceResponses,
  invalidatePresenceByObjectCache,
  NO_COMPANY_ID,
  SIGUR_COMPANY_ID_PREFIX,
  type IPresenceByObjectResponse,
} from './skud-presence-by-object.service.js';

function makePresenceItem(overrides: Partial<{
  employee_id: number;
  full_name: string;
  status: 'online' | 'offline' | 'unknown';
  last_access_point: string | null;
  first_entry: string | null;
  since: string | null;
  position_name: string | null;
  department_name: string | null;
}>) {
  return {
    employee_id: overrides.employee_id ?? 1,
    full_name: overrides.full_name ?? 'Сотрудник',
    department_name: overrides.department_name ?? null,
    position_name: overrides.position_name ?? null,
    status: overrides.status ?? 'online',
    since: overrides.since ?? '09:00:00',
    first_entry: overrides.first_entry ?? '09:00:00',
    total_hours: null,
    exit_count: 0,
    time_outside_minutes: 0,
    last_access_point: overrides.last_access_point ?? null,
    punctuality_percent: null,
  };
}

function makeSigurMatch(rootId: number, rootName: string, deptId: number, deptName: string) {
  return {
    root: { sigur_department_id: rootId, name: rootName },
    department: { sigur_department_id: deptId, name: deptName },
  };
}

function makeTravelObject(id: string, name: string, accessPoints: string[]) {
  return {
    id,
    name,
    is_active: true,
    access_points: accessPoints,
    has_map: false,
    mapped_points_count: 0,
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2025-01-01T00:00:00Z',
  };
}

beforeEach(() => {
  invalidatePresenceByObjectCache();
  pgQuery.mockReset();
  presenceMock.mockReset();
  travelMock.mockReset();
  companyResolveMock.mockReset();
  internalPointsMock.mockReset();
  sigurResolveMock.mockReset();

  pgQuery.mockResolvedValue([]);
  presenceMock.mockResolvedValue([]);
  travelMock.mockResolvedValue([]);
  companyResolveMock.mockResolvedValue({
    rootId: 'root',
    companyByDeptId: new Map(),
    companyMeta: new Map(),
    companyBySigurId: new Map(),
    companyByNormalizedName: new Map(),
    customerSigurDeptIds: new Set(),
  });
  internalPointsMock.mockResolvedValue(new Set());
  sigurResolveMock.mockResolvedValue(new Map());
  sigurResolveByIdMock.mockReset();
  sigurResolveByIdMock.mockResolvedValue(new Map());
});

afterEach(() => {
  invalidatePresenceByObjectCache();
});

describe('getPresenceByObject', () => {
  it('returns empty buckets when no presence and no travel objects', async () => {
    const data = await getPresenceByObject();
    expect(data.total_online).toBe(0);
    expect(data.buckets).toEqual([]);
  });

  it('includes travel object with zero online when no one is at it', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    const data = await getPresenceByObject();
    expect(data.total_online).toBe(0);
    expect(data.buckets).toHaveLength(1);
    expect(data.buckets[0]).toMatchObject({ object_id: 'obj-1', online_count: 0, companies: [] });
  });

  it('filters offline employees and groups online by object/company', async () => {
    travelMock.mockResolvedValue([
      makeTravelObject('obj-1', 'Склад', ['Турникет-1']),
      makeTravelObject('obj-2', 'Офис', ['Дверь-А']),
    ]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, full_name: 'Иванов', status: 'online', last_access_point: 'Турникет-1', first_entry: '08:00:00' }),
      makePresenceItem({ employee_id: 2, full_name: 'Петров', status: 'online', last_access_point: 'Дверь-А', first_entry: '09:30:00' }),
      makePresenceItem({ employee_id: 3, full_name: 'Сидоров', status: 'offline', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM employees')) {
        return Promise.resolve([
          { id: 1, org_department_id: 'dept-A' },
          { id: 2, org_department_id: 'dept-B' },
        ]);
      }
      return Promise.resolve([]);
    });
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([
        ['dept-A', 'company-1'],
        ['dept-B', 'company-2'],
      ]),
      companyMeta: new Map([
        ['company-1', { id: 'company-1', name: 'ООО Альфа', sigur_department_id: 100 }],
        ['company-2', { id: 'company-2', name: 'ООО Бета', sigur_department_id: 200 }],
      ]),
      companyBySigurId: new Map([[100, 'company-1'], [200, 'company-2']]),
      companyByNormalizedName: new Map([['ооо альфа', 'company-1'], ['ооо бета', 'company-2']]),
      customerSigurDeptIds: new Set(),
    });

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(2);
    expect(data.buckets).toHaveLength(2);

    const totalFromBuckets = data.buckets.reduce((sum, b) => sum + b.online_count, 0);
    expect(totalFromBuckets).toBe(2);

    for (const bucket of data.buckets) {
      const sum = bucket.companies.reduce((s, c) => s + c.online_count, 0);
      expect(sum).toBe(bucket.online_count);
    }

    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.online_count).toBe(1);
    expect(sklad.companies[0].company_name).toBe('ООО Альфа');
    expect(sklad.companies[0].employees[0].full_name).toBe('Иванов');
    expect(sklad.companies[0].employees[0].is_unsynced).toBe(false);
  });

  it('overrides synced department_name with Sigur match when sigur_employee_id resolves', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({
        employee_id: 1,
        full_name: 'Иванов',
        status: 'online',
        last_access_point: 'Турникет-1',
        department_name: 'Старое имя из БД',
      }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees')
        ? [{ id: 1, org_department_id: 'dept-A', sigur_employee_id: 777 }]
        : []),
    );
    sigurResolveByIdMock.mockResolvedValue(new Map([
      [777, makeSigurMatch(100, 'ООО Альфа', 50, 'Бригада из Sigur')],
    ]));
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'ООО Альфа', sigur_department_id: 100 }]]),
      companyBySigurId: new Map([[100, 'company-1']]),
      companyByNormalizedName: new Map([['ооо альфа', 'company-1']]),
      customerSigurDeptIds: new Set(),
    });

    const data = await getPresenceByObject();
    const emp = data.buckets[0].companies[0].employees[0];
    expect(emp.department_name).toBe('Бригада из Sigur');
  });

  it('falls back to presence department_name when sigur_employee_id is null', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({
        employee_id: 1,
        full_name: 'Иванов',
        status: 'online',
        last_access_point: 'Турникет-1',
        department_name: 'Имя из org_departments',
      }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees')
        ? [{ id: 1, org_department_id: 'dept-A', sigur_employee_id: null }]
        : []),
    );
    // sigurResolveByIdMock возвращает пустую Map (default).
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'ООО Альфа', sigur_department_id: 100 }]]),
      companyBySigurId: new Map([[100, 'company-1']]),
      companyByNormalizedName: new Map([['ооо альфа', 'company-1']]),
      customerSigurDeptIds: new Set(),
    });

    const data = await getPresenceByObject();
    const emp = data.buckets[0].companies[0].employees[0];
    expect(emp.department_name).toBe('Имя из org_departments');
  });

  it('propagates department_name from synced presence into employee row', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({
        employee_id: 1,
        full_name: 'Иванов',
        status: 'online',
        last_access_point: 'Турникет-1',
        department_name: 'Бригада №3',
      }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees') ? [{ id: 1, org_department_id: 'dept-A' }] : []),
    );
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'ООО Альфа', sigur_department_id: 100 }]]),
      companyBySigurId: new Map([[100, 'company-1']]),
      companyByNormalizedName: new Map([['ооо альфа', 'company-1']]),
      customerSigurDeptIds: new Set(),
    });

    const data = await getPresenceByObject();
    const emp = data.buckets[0].companies[0].employees[0];
    expect(emp.department_name).toBe('Бригада №3');
  });

  it('puts employee without department into __no_company__', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 10, status: 'online', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees') ? [{ id: 10, org_department_id: null }] : []),
    );

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(1);
    const bucket = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(bucket.companies[0].company_id).toBe(NO_COMPANY_ID);
  });

  it('routes employee with unmatched access_point to "Без объекта" bucket', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 20, status: 'online', last_access_point: 'Незнакомая-точка' }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees') ? [{ id: 20, org_department_id: null }] : []),
    );

    const data = await getPresenceByObject();
    const noObject = data.buckets.find(b => b.object_id === null);
    expect(noObject).toBeDefined();
    expect(noObject!.online_count).toBe(1);
    const sklad = data.buckets.find(b => b.object_id === 'obj-1');
    expect(sklad!.online_count).toBe(0);
  });

  it('groups unsynced by Sigur department (direct folder), not root', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Иванов Иван', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });
    sigurResolveMock.mockResolvedValue(new Map([
      ['иванов иван', makeSigurMatch(999, 'Подрядчик X', 555, 'Электромонтаж')],
    ]));

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(1);
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.online_count).toBe(1);
    // companyId/name теперь из непосредственного department (555/Электромонтаж),
    // а не root (999/Подрядчик X).
    expect(sklad.companies[0].company_id).toBe(`${SIGUR_COMPANY_ID_PREFIX}555`);
    expect(sklad.companies[0].company_name).toBe('Электромонтаж');
    expect(sklad.companies[0].employees[0].is_unsynced).toBe(true);
    expect(sklad.companies[0].employees[0].full_name).toBe('Иванов Иван');
    expect(sklad.companies[0].employees[0].department_name).toBe('Электромонтаж');
  });

  it('splits unsynced with same root into separate groups by department', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Первый Один', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
          { physical_person: 'Второй Два', event_time: '09:05:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });
    // Оба под одним root «Подрядчик X», но в разных department.
    sigurResolveMock.mockResolvedValue(new Map([
      ['первый один', makeSigurMatch(999, 'Подрядчик X', 555, 'Электромонтаж')],
      ['второй два', makeSigurMatch(999, 'Подрядчик X', 777, 'Сантехники')],
    ]));

    const data = await getPresenceByObject();
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.companies).toHaveLength(2);
    const names = sklad.companies.map(c => c.company_name).sort();
    expect(names).toEqual(['Сантехники', 'Электромонтаж']);
  });

  it('keeps unsynced and synced in separate groups (Sigur department is the new grouping key)', async () => {
    // Раньше unsynced мерджился в local company по sigur_department_id.
    // Сейчас unsynced группируется по Sigur department.name — это отдельный
    // отдел, даже если он лежит под той же root-компанией.
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, full_name: 'Synced One', status: 'online', last_access_point: 'Турникет-1', first_entry: '08:00:00' }),
    ]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM employees')) {
        return Promise.resolve([{ id: 1, org_department_id: 'dept-A' }]);
      }
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Чужой Иван', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'ООО Альфа', sigur_department_id: 100 }]]),
      companyBySigurId: new Map([[100, 'company-1']]),
      companyByNormalizedName: new Map([['ооо альфа', 'company-1']]),
      customerSigurDeptIds: new Set(),
    });
    sigurResolveMock.mockResolvedValue(new Map([
      ['чужой иван', makeSigurMatch(100, 'ООО Альфа', 110, 'Бригада №2')],
    ]));

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(2);
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.online_count).toBe(2);
    // Две группы: local company-1 (synced) и Sigur department sigur::110 (unsynced).
    expect(sklad.companies).toHaveLength(2);
    const byId = new Map(sklad.companies.map(c => [c.company_id, c]));
    expect(byId.get('company-1')!.online_count).toBe(1);
    expect(byId.get('company-1')!.employees[0].is_unsynced).toBe(false);
    expect(byId.get(`${SIGUR_COMPANY_ID_PREFIX}110`)!.online_count).toBe(1);
    expect(byId.get(`${SIGUR_COMPANY_ID_PREFIX}110`)!.company_name).toBe('Бригада №2');
    expect(byId.get(`${SIGUR_COMPANY_ID_PREFIX}110`)!.employees[0].is_unsynced).toBe(true);
  });

  it('post-merges company duplicates within bucket by normalized name (local + sigur::ID)', async () => {
    // Safety net: local company-1 «Бригада №2» (synced) и Sigur department «Бригада №2»
    // (unsynced, sigur::110) имеют идентичное имя → post-merge на финализации
    // сливает их в одну запись (local выигрывает).
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'ЖК Инжой', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, full_name: 'Synced One', status: 'online', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM employees')) {
        return Promise.resolve([{ id: 1, org_department_id: 'dept-A' }]);
      }
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Чужой Иван', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'Бригада №2', sigur_department_id: null }]]),
      companyBySigurId: new Map(),
      companyByNormalizedName: new Map(),
      customerSigurDeptIds: new Set(),
    });
    // Unsynced: Sigur department.name = «Бригада №2» (совпадает с local company-1.name).
    sigurResolveMock.mockResolvedValue(new Map([
      ['чужой иван', makeSigurMatch(999, 'Подрядчик X', 110, 'Бригада №2')],
    ]));

    const data = await getPresenceByObject();
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    // Post-merge сливает sigur::110 в company-1 по совпадению имени.
    expect(sklad.companies).toHaveLength(1);
    expect(sklad.companies[0].company_id).toBe('company-1');
    expect(sklad.companies[0].online_count).toBe(2);
  });

  it('post-merge keeps __no_company__ standalone (never absorbs real companies)', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, status: 'online', last_access_point: 'Турникет-1' }),
      makePresenceItem({ employee_id: 2, status: 'online', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) =>
      Promise.resolve(sql.includes('FROM employees')
        ? [
            { id: 1, org_department_id: null }, // → NO_COMPANY_ID
            { id: 2, org_department_id: 'dept-A' }, // → company-1 «Без компании» (теоретически)
          ]
        : []),
    );
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-A', 'company-1']]),
      // У company-1 имя случайно тоже «Без компании» — проверяем, что NO_COMPANY_ID
      // не сливается с реальной компанией даже при таком совпадении.
      companyMeta: new Map([['company-1', { id: 'company-1', name: 'Без компании', sigur_department_id: null }]]),
      companyBySigurId: new Map(),
      companyByNormalizedName: new Map(),
      customerSigurDeptIds: new Set(),
    });

    const data = await getPresenceByObject();
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.companies).toHaveLength(2);
    const ids = sklad.companies.map(c => c.company_id).sort();
    expect(ids).toEqual([NO_COMPANY_ID, 'company-1'].sort());
  });

  it('«Организации заказчиков» — последней строкой, даже когда людей в ней больше', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Wave', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, full_name: 'Свой', last_access_point: 'Турникет-1' }),
      makePresenceItem({ employee_id: 2, full_name: 'Заказчик Один', last_access_point: 'Турникет-1' }),
      makePresenceItem({ employee_id: 3, full_name: 'Заказчик Два', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) => Promise.resolve(sql.includes('FROM employees')
      ? [
        { id: 1, org_department_id: 'dept-su10', sigur_employee_id: null },
        { id: 2, org_department_id: 'dept-customer', sigur_employee_id: null },
        { id: 3, org_department_id: 'dept-customer-sub', sigur_employee_id: null },
      ]
      : []));
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([
        ['dept-su10', 'company-su10'],
        ['dept-customer', 'customers'],
        ['dept-customer-sub', 'customers'],
      ]),
      companyMeta: new Map([
        ['company-su10', { id: 'company-su10', name: '(СУ-10) ООО СУ-10', sigur_department_id: 1 }],
        ['customers', { id: 'customers', name: 'Организации заказчиков', sigur_department_id: null }],
      ]),
      companyBySigurId: new Map(),
      companyByNormalizedName: new Map(),
      customerSigurDeptIds: new Set([700]),
    });

    const data = await getPresenceByObject();
    const wave = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(wave.companies.map(c => [c.company_id, c.online_count])).toEqual([
      ['company-su10', 1],
      ['customers', 2],
    ]);
    expect(wave.online_count).toBe(3);
  });

  it('человек без карточки из ветки заказчика — в «Организациях заказчиков», а не группой своей папки', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Wave', ['Турникет-1'])]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 2, full_name: 'Заказчик С Карточкой', last_access_point: 'Турникет-1' }),
    ]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Гость Заказчика', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
          { physical_person: 'Подрядчик Чужой', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      if (sql.includes('FROM employees')) {
        return Promise.resolve([{ id: 2, org_department_id: 'dept-customer', sigur_employee_id: null }]);
      }
      return Promise.resolve([]);
    });
    sigurResolveMock.mockResolvedValue(new Map([
      ['гость заказчика', makeSigurMatch(62585, 'Подрядные организации', 700, 'Стройинвест ООО')],
      ['подрядчик чужой', makeSigurMatch(62585, 'Подрядные организации', 555, 'Электромонтаж')],
    ]));
    companyResolveMock.mockResolvedValue({
      rootId: 'root',
      companyByDeptId: new Map([['dept-customer', 'customers']]),
      companyMeta: new Map([
        ['customers', { id: 'customers', name: 'Организации заказчиков', sigur_department_id: null }],
      ]),
      companyBySigurId: new Map(),
      companyByNormalizedName: new Map(),
      customerSigurDeptIds: new Set([700]),
    });

    const data = await getPresenceByObject();
    const wave = data.buckets.find(b => b.object_id === 'obj-1')!;
    const customers = wave.companies.find(c => c.company_id === 'customers')!;
    expect(customers.company_name).toBe('Организации заказчиков');
    expect(customers.online_count).toBe(2);
    expect(customers.employees.find(e => e.is_unsynced)?.department_name).toBe('Стройинвест ООО');
    // Чужая папка — как раньше, своей группой; заказчики — последней.
    expect(wave.companies.map(c => c.company_id)).toEqual([`${SIGUR_COMPANY_ID_PREFIX}555`, 'customers']);
  });

  it('puts unsynced person into __no_company__ when Sigur did not resolve', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Гость Безымянный', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });
    // sigurResolveMock возвращает пустую Map (по умолчанию)
    const data = await getPresenceByObject();
    const sklad = data.buckets.find(b => b.object_id === 'obj-1')!;
    expect(sklad.companies[0].company_id).toBe(NO_COMPANY_ID);
    expect(sklad.companies[0].employees[0].is_unsynced).toBe(true);
  });

  it('treats unsynced with last event=exit as offline (not in online_count)', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        // events DESC: latest event is exit at 18:00, earlier entry at 09:00.
        return Promise.resolve([
          { physical_person: 'Уходящий', event_time: '18:00:00', direction: 'exit', access_point: 'Турникет-1' },
          { physical_person: 'Уходящий', event_time: '09:00:00', direction: 'entry', access_point: 'Турникет-1' },
        ]);
      }
      return Promise.resolve([]);
    });

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(0);
  });

  it('excludes events on internal access points', async () => {
    internalPointsMock.mockResolvedValue(new Set(['Внутренний-1']));
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skud_events') && sql.includes('employee_id IS NULL')) {
        return Promise.resolve([
          { physical_person: 'Тестовый', event_time: '09:00:00', direction: 'entry', access_point: 'Внутренний-1' },
        ]);
      }
      return Promise.resolve([]);
    });

    const data = await getPresenceByObject();
    expect(data.total_online).toBe(0);
  });

  it('sorts buckets by online_count DESC then by name', async () => {
    travelMock.mockResolvedValue([
      makeTravelObject('a', 'Антарктида', ['ap-a']),
      makeTravelObject('b', 'Бункер', ['ap-b']),
      makeTravelObject('c', 'Вышка', ['ap-c']),
    ]);
    presenceMock.mockResolvedValue([
      makePresenceItem({ employee_id: 1, status: 'online', last_access_point: 'ap-b' }),
      makePresenceItem({ employee_id: 2, status: 'online', last_access_point: 'ap-b' }),
      makePresenceItem({ employee_id: 3, status: 'online', last_access_point: 'ap-c' }),
    ]);
    pgQuery.mockResolvedValue([
      { id: 1, org_department_id: null },
      { id: 2, org_department_id: null },
      { id: 3, org_department_id: null },
    ]);

    const data = await getPresenceByObject();
    expect(data.buckets.map(b => b.object_id)).toEqual(['b', 'c', 'a']);
  });

  it('caches result within TTL', async () => {
    travelMock.mockResolvedValue([makeTravelObject('obj-1', 'Склад', ['Турникет-1'])]);
    await getPresenceByObject();
    await getPresenceByObject();
    expect(travelMock).toHaveBeenCalledTimes(1);
    expect(presenceMock).toHaveBeenCalledTimes(1);
  });

  it('reloads after invalidation', async () => {
    travelMock.mockResolvedValue([]);
    await getPresenceByObject();
    invalidatePresenceByObjectCache();
    await getPresenceByObject();
    expect(travelMock).toHaveBeenCalledTimes(2);
  });
});

describe('filterPresenceByEmployeeIds', () => {
  function makeEmployee(id: number, unsynced = false) {
    return {
      employee_id: id,
      full_name: `Сотрудник ${id}`,
      position_name: null,
      department_name: null,
      first_entry: '09:00:00',
      last_access_point: 'Турникет-1',
      since: '09:00:00',
      is_unsynced: unsynced,
    };
  }

  function makeSnapshot(): IPresenceByObjectResponse {
    return {
      generated_at: '2026-06-02T09:00:00Z',
      total_online: 4,
      scope_mode: 'all',
      buckets: [
        {
          object_id: 'obj-1',
          object_name: 'Склад',
          has_map: false,
          online_count: 3,
          companies: [
            { company_id: 'c-1', company_name: 'Альфа', online_count: 2, employees: [makeEmployee(1), makeEmployee(2)] },
            { company_id: 'c-2', company_name: 'Бета', online_count: 1, employees: [makeEmployee(3)] },
          ],
        },
        {
          object_id: 'obj-2',
          object_name: 'Офис',
          has_map: false,
          online_count: 1,
          companies: [
            { company_id: 'c-3', company_name: 'Гамма', online_count: 1, employees: [makeEmployee(99)] },
          ],
        },
      ],
    };
  }

  it('keeps only allowed employees, drops empty companies/buckets, recounts', () => {
    const snapshot = makeSnapshot();
    const result = filterPresenceByEmployeeIds(snapshot, new Set([1, 3]));

    expect(result.scope_mode).toBe('employee');
    expect(result.total_online).toBe(2);
    expect(result.buckets).toHaveLength(1);
    const sklad = result.buckets[0];
    expect(sklad.object_id).toBe('obj-1');
    expect(sklad.online_count).toBe(2);
    expect(sklad.companies).toHaveLength(2);
    expect(sklad.companies.find(c => c.company_id === 'c-1')!.employees.map(e => e.employee_id)).toEqual([1]);
    expect(sklad.companies.find(c => c.company_id === 'c-1')!.online_count).toBe(1);
    expect(sklad.companies.find(c => c.company_id === 'c-2')!.employees.map(e => e.employee_id)).toEqual([3]);
  });

  it('excludes unsynced employees even if id collides with allowed set', () => {
    const snapshot: IPresenceByObjectResponse = {
      generated_at: 'x',
      total_online: 1,
      buckets: [{
        object_id: 'obj-1', object_name: 'Склад', has_map: false, online_count: 1,
        companies: [{ company_id: 'c-1', company_name: 'Альфа', online_count: 1, employees: [makeEmployee(5, true)] }],
      }],
    };
    const result = filterPresenceByEmployeeIds(snapshot, new Set([5]));
    expect(result.total_online).toBe(0);
    expect(result.buckets).toHaveLength(0);
  });

  it('does not mutate the source snapshot', () => {
    const snapshot = makeSnapshot();
    filterPresenceByEmployeeIds(snapshot, new Set([1]));
    expect(snapshot.total_online).toBe(4);
    expect(snapshot.buckets).toHaveLength(2);
    expect(snapshot.buckets[0].companies[0].employees).toHaveLength(2);
  });
});

describe('mergePresenceResponses', () => {
  function makeBucket(objectId: string, name: string, online: number, isPartial?: boolean) {
    return {
      object_id: objectId,
      object_name: name,
      has_map: false,
      online_count: online,
      companies: [{ company_id: 'c', company_name: 'К', online_count: online, employees: [] }],
      ...(isPartial ? { is_partial: true } : {}),
    };
  }

  function makeResp(buckets: ReturnType<typeof makeBucket>[]): IPresenceByObjectResponse {
    return {
      generated_at: '2026-06-22T09:00:00Z',
      total_online: buckets.reduce((s, b) => s + b.online_count, 0),
      scope_mode: 'object',
      buckets,
    };
  }

  it('concatenates buckets, sums total, sorts by count DESC, sets object_employee', () => {
    const assigned = makeResp([makeBucket('obj-1', 'ЖК Инжой', 3)]);
    const elsewhere = makeResp([
      makeBucket('obj-2', 'Стройка-2', 5, true),
      makeBucket('obj-3', 'Стройка-3', 1, true),
    ]);

    const merged = mergePresenceResponses(assigned, elsewhere);

    expect(merged.scope_mode).toBe('object_employee');
    expect(merged.total_online).toBe(9);
    expect(merged.buckets.map(b => b.object_id)).toEqual(['obj-2', 'obj-1', 'obj-3']);
    // Назначенный объект — полный (без is_partial), чужие — частичные.
    expect(merged.buckets.find(b => b.object_id === 'obj-1')!.is_partial).toBeUndefined();
    expect(merged.buckets.find(b => b.object_id === 'obj-2')!.is_partial).toBe(true);
  });

  it('does not mutate inputs (cached refs preserved, original order intact)', () => {
    const assignedBuckets = [makeBucket('obj-1', 'ЖК Инжой', 1)];
    const assigned = makeResp(assignedBuckets);
    const elsewhere = makeResp([makeBucket('obj-2', 'Стройка-2', 9, true)]);

    const beforeRef = assigned.buckets[0];
    const merged = mergePresenceResponses(assigned, elsewhere);

    expect(assigned.buckets).toHaveLength(1);
    expect(assigned.buckets[0]).toBe(beforeRef);
    expect(assigned.total_online).toBe(1);
    expect(assigned.scope_mode).toBe('object');
    // Слитый массив — новый, исходный bucket переиспользован по ссылке.
    expect(merged.buckets).not.toBe(assigned.buckets);
    expect(merged.buckets).toContain(beforeRef);
  });
});
