import { beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery, contractorRootMock } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  contractorRootMock: vi.fn(),
}));
vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('../config/contractor.js', () => ({
  getContractorRootId: contractorRootMock,
}));

import { getCompanyResolveIndex, invalidateDeptTreeCache } from './skud-shared.service.js';
import { CUSTOMER_GROUP_ID, CUSTOMER_GROUP_NAME } from './skud-customer-group.js';

// «Объект» → СУ-10 (+ отдел), «Подрядные организации» → Стройинвест (+ участок) и Альфа; «Уволенные».
const TREE = [
  { id: 'root', parent_id: null, name: 'Объект', sigur_department_id: null },
  { id: 'su10', parent_id: 'root', name: '(СУ-10) ООО СУ-10', sigur_department_id: 1 },
  { id: 'su10-pto', parent_id: 'su10', name: 'ПТО', sigur_department_id: 2 },
  { id: 'contr', parent_id: 'root', name: 'Подрядные организации', sigur_department_id: 62585 },
  { id: 'stroyinvest', parent_id: 'contr', name: 'Стройинвест ООО', sigur_department_id: 700 },
  { id: 'stroyinvest-site', parent_id: 'stroyinvest', name: 'Участок 1', sigur_department_id: 701 },
  { id: 'alfa', parent_id: 'contr', name: 'ООО Альфа', sigur_department_id: 800 },
  { id: 'fired', parent_id: 'root', name: 'Уволенные', sigur_department_id: 900 },
];

const mockMarks = (marks: string[] | Error) => {
  pgQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM org_departments')) return Promise.resolve(TREE);
    if (sql.includes('FROM skud_presence_customer_orgs')) {
      return marks instanceof Error ? Promise.reject(marks) : Promise.resolve(marks.map(id => ({ org_department_id: id })));
    }
    return Promise.resolve([]);
  });
};

beforeEach(() => {
  invalidateDeptTreeCache();
  pgQuery.mockReset();
  contractorRootMock.mockReset();
  contractorRootMock.mockResolvedValue('contr');
});

describe('getCompanyResolveIndex — «Организации заказчиков»', () => {
  it('сама отмеченная организация и её поддерево — в группе заказчиков, прочие подрядчики — в «Подрядных»', async () => {
    mockMarks(['stroyinvest']);
    const index = await getCompanyResolveIndex();

    expect(index.companyByDeptId.get('stroyinvest')).toBe(CUSTOMER_GROUP_ID);
    expect(index.companyByDeptId.get('stroyinvest-site')).toBe(CUSTOMER_GROUP_ID);
    expect(index.companyByDeptId.get('alfa')).toBe('contr');
    expect(index.companyByDeptId.get('contr')).toBe('contr');
    expect(index.companyByDeptId.get('su10-pto')).toBe('su10');
    expect(index.companyMeta.get(CUSTOMER_GROUP_ID)?.name).toBe(CUSTOMER_GROUP_NAME);
    expect(index.companyByNormalizedName.get('организации заказчиков')).toBe(CUSTOMER_GROUP_ID);
    expect([...index.customerSigurDeptIds].sort()).toEqual([700, 701]);
  });

  it('без отметок — как до 397: группы нет', async () => {
    mockMarks([]);
    const index = await getCompanyResolveIndex();

    expect(index.companyByDeptId.get('stroyinvest')).toBe('contr');
    expect(index.companyMeta.has(CUSTOMER_GROUP_ID)).toBe(false);
    expect(index.customerSigurDeptIds.size).toBe(0);
  });

  it('отметка на узле вне «Подрядных организаций» не действует (ветка СУ-10 не уходит в заказчики)', async () => {
    mockMarks(['su10', 'stroyinvest-site']);
    const index = await getCompanyResolveIndex();

    expect(index.companyByDeptId.get('su10')).toBe('su10');
    expect(index.companyByDeptId.get('su10-pto')).toBe('su10');
    // Подотдел организации — не прямой ребёнок «Подрядных»: отметка на нём не учитывается.
    expect(index.companyByDeptId.get('stroyinvest-site')).toBe('contr');
    expect(index.companyMeta.has(CUSTOMER_GROUP_ID)).toBe(false);
  });

  it('«Подрядные организации» не найдены — отметки не действуют', async () => {
    contractorRootMock.mockResolvedValue(null);
    mockMarks(['stroyinvest']);
    const index = await getCompanyResolveIndex();

    expect(index.companyByDeptId.get('stroyinvest')).toBe('contr');
  });

  it('таблицы 397 ещё нет (42P01) — экран работает как раньше, а не падает', async () => {
    mockMarks(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    const index = await getCompanyResolveIndex();

    expect(index.companyByDeptId.get('stroyinvest')).toBe('contr');
  });

  it('прочая ошибка чтения отметок не глотается', async () => {
    mockMarks(Object.assign(new Error('connection reset'), { code: '08006' }));
    await expect(getCompanyResolveIndex()).rejects.toThrow('connection reset');
  });
});
