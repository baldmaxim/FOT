import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../api/client';
import { useToast } from '../contexts/ToastContext';
import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipRoster,
  type IPayslipRosterRow,
} from '../services/payrollPayslipsService';

export interface IPayslipAccess {
  /** Сотрудники, у кого сейчас меняется галочка. */
  pendingIds: ReadonlySet<number>;
  /** Идёт «Всем сотрудникам» или «Отделу…». */
  busy: boolean;
  setEmployee: (row: IPayslipRosterRow, allowed: boolean) => Promise<void>;
  setAll: (enabled: boolean) => Promise<void>;
  /** true — сохранено (окно отдела можно закрыть). */
  setDepartment: (month: string, departmentId: string, allowed: boolean) => Promise<boolean>;
}

/**
 * Доступ к расчётному листу в ЛК из окна «Расчётные листы»: галочка сотрудника, «Отделу…», «Всем сотрудникам».
 * Подтверждение — в окне; здесь запрос, правка загруженных месяцев (доступ от месяца не зависит) и тосты.
 */
export const usePayslipAccess = (): IPayslipAccess => {
  const queryClient = useQueryClient();
  const { success: showSuccess, error: showError } = useToast();
  const [pendingIds, setPendingIds] = useState<ReadonlySet<number>>(() => new Set());
  const [busy, setBusy] = useState(false);

  // Состав перечитывается при возврате в окно: запрос, начатый до сохранения, иначе вернул бы прежние галочки поверх правки.
  // Отменяем только перечитывание загруженного месяца: первая загрузка после отмены осталась бы без данных.
  const patchRosters = useCallback(async (patch: (roster: IPayslipRoster) => IPayslipRoster) => {
    await queryClient.cancelQueries({
      queryKey: PAYROLL_PAYSLIPS_KEYS.rosters,
      predicate: query => query.state.data !== undefined,
    });
    queryClient.setQueriesData<IPayslipRoster>({ queryKey: PAYROLL_PAYSLIPS_KEYS.rosters }, old => (old ? patch(old) : old));
  }, [queryClient]);

  const markRows = useCallback((ids: ReadonlySet<number>, allowed: boolean) => patchRosters(roster => ({
    ...roster,
    rows: roster.rows.map(row => (ids.has(row.employee_id) ? { ...row, in_access_list: allowed } : row)),
  })), [patchRosters]);

  // Строка под листком «сотрудник этот месяц не видит» зависит от доступа.
  const refreshPayslips = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: PAYROLL_PAYSLIPS_KEYS.payslips });
  }, [queryClient]);

  const fail = useCallback((err: unknown) => {
    showError(err instanceof ApiError && err.status < 500 ? err.message : 'Не удалось изменить доступ');
  }, [showError]);

  const setEmployee = useCallback(async (row: IPayslipRosterRow, allowed: boolean) => {
    if (pendingIds.has(row.employee_id)) return;
    setPendingIds(prev => new Set(prev).add(row.employee_id));
    try {
      await payrollPayslipsService.setAccess(row.employee_id, allowed);
      await markRows(new Set([row.employee_id]), allowed);
      refreshPayslips();
    } catch (err) {
      fail(err);
    } finally {
      setPendingIds(prev => {
        const next = new Set(prev);
        next.delete(row.employee_id);
        return next;
      });
    }
  }, [fail, markRows, pendingIds, refreshPayslips]);

  const setAll = useCallback(async (enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await payrollPayslipsService.setAccessAll(enabled);
      await patchRosters(roster => ({ ...roster, access_all: enabled }));
      refreshPayslips();
      showSuccess(enabled ? 'Расчётный лист открыт всем сотрудникам' : 'Расчётный лист открыт только отмеченным');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }, [busy, fail, patchRosters, refreshPayslips, showSuccess]);

  const setDepartment = useCallback(async (month: string, departmentId: string, allowed: boolean) => {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await payrollPayslipsService.setAccessDepartment(month, departmentId, allowed);
      await markRows(new Set(result.employee_ids), allowed);
      refreshPayslips();
      const name = result.department_name ?? 'подразделение';
      showSuccess(`${allowed ? 'Доступ открыт' : 'Доступ закрыт'}: ${name}, ${result.total} сотр.`);
      return true;
    } catch (err) {
      fail(err);
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy, fail, markRows, refreshPayslips, showSuccess]);

  return { pendingIds, busy, setEmployee, setAll, setDepartment };
};
