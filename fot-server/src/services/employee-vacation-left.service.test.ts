import { beforeEach, describe, expect, it, vi } from 'vitest';

// Остаток отпуска карточки: подрядчику (отдел под «Подрядными организациями», у уволенного — отдел до увольнения)
// остаток не считается — принятому после выгрузки 1С он иначе вышел бы «с нуля от даты приёма»; штату — цифра ЛК.

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  getContractorRootId: vi.fn(),
  getEmployeeVacationLeft: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ queryOne: mocks.queryOne }));
vi.mock('../config/contractor.js', () => ({ getContractorRootId: mocks.getContractorRootId }));
vi.mock('./payroll/employee-payslip.service.js', () => ({ getEmployeeVacationLeft: mocks.getEmployeeVacationLeft }));

const { getCardVacationLeft } = await import('./employee-vacation-left.service.js');

const ROOT = '00000000-0000-0000-0000-0000000000aa';
const LEFT = { days: '11.30', until: '2026-12-11' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getContractorRootId.mockResolvedValue(ROOT);
  mocks.queryOne.mockResolvedValue({ contractor: false });
  mocks.getEmployeeVacationLeft.mockResolvedValue(LEFT);
});

describe('getCardVacationLeft', () => {
  it('штат — остаток ЛК на переданный день', async () => {
    expect(await getCardVacationLeft(441, '2026-12-11')).toEqual({ staff: true, left: LEFT });
    expect(mocks.getEmployeeVacationLeft).toHaveBeenCalledWith(441, '2026-12-11');
    const [sql, params] = mocks.queryOne.mock.calls[0];
    expect(params).toEqual([441, ROOT]);
    // Отдел — с учётом увольнения (effectiveDepartmentSql), поддерево корня подрядчиков.
    expect(sql).toContain('employee_dismissal_events');
    expect(sql).toContain('get_descendant_department_ids(ARRAY[$2::uuid])');
  });

  it('штат без остатка 1С — left: null', async () => {
    mocks.getEmployeeVacationLeft.mockResolvedValue(null);
    expect(await getCardVacationLeft(441, '2026-12-11')).toEqual({ staff: true, left: null });
  });

  it('подрядчик — staff: false, остаток не считается', async () => {
    mocks.queryOne.mockResolvedValue({ contractor: true });
    expect(await getCardVacationLeft(15529, '2026-12-11')).toEqual({ staff: false, left: null });
    expect(mocks.getEmployeeVacationLeft).not.toHaveBeenCalled();
  });

  it('корня «Подрядные организации» нет — проверки нет, остаток как у штата', async () => {
    mocks.getContractorRootId.mockResolvedValue(null);
    expect(await getCardVacationLeft(441, '2026-12-11')).toEqual({ staff: true, left: LEFT });
    expect(mocks.queryOne).not.toHaveBeenCalled();
  });
});
