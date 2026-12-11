import { queryOne } from '../config/postgres.js';
import { getContractorRootId } from '../config/contractor.js';
import { effectiveDepartmentSql } from './employees-export.service.js';
import { getEmployeeVacationLeft, type IEmployeeVacationLeft } from './payroll/employee-payslip.service.js';

/**
 * Остаток отпуска для карточки. staff=false — подрядчик (отдел под «Подрядными организациями», у уволенного — отдел до
 * увольнения): строки в карточке нет, остаток не считается — иначе принятому после выгрузки 1С он посчитался бы «с нуля от
 * даты приёма» (решение 11.12.2026). Штату — та же цифра, что в ЛК; left=null — остатка 1С нет.
 */
export interface ICardVacationLeft {
  staff: boolean;
  left: IEmployeeVacationLeft | null;
}

export const getCardVacationLeft = async (employeeId: number, today: string): Promise<ICardVacationLeft> => {
  const contractorRootId = await getContractorRootId();
  if (contractorRootId) {
    const row = await queryOne<{ contractor: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM employees e
          WHERE e.id = $1
            AND ${effectiveDepartmentSql('e')} IN (SELECT id FROM public.get_descendant_department_ids(ARRAY[$2::uuid]))
       ) AS contractor`,
      [employeeId, contractorRootId],
    );
    if (row?.contractor) return { staff: false, left: null };
  }
  return { staff: true, left: await getEmployeeVacationLeft(employeeId, today) };
};
