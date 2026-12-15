import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { DORMITORY_STAYS_KEY } from '../../../services/dormitoryService';
import { PAYROLL_SUMMARY_KEYS } from '../../../services/payrollSummaryService';
import { TIMESHEET_SALARY_KEY_PREFIX } from '../../../utils/deductionQueries';
import {
  PAYROLL_TERMS_PREFIX,
  payrollRegistryService,
  type IHousingAllowanceRow,
  type IPayrollSupplementRow,
} from '../../../services/payrollRegistryService';
import {
  oneTimeDuplicateQuestion,
  oneTimeRestoreQuestion,
  runDocumentRestore,
  type DocumentRestoreStatus,
} from '../../../utils/documentRestore';
import { formatDate } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  canEditSupplement,
  housingRowKey,
  plannedRemoval,
  stayRemovalMode,
  supplementPeriod,
  supplementRowKey,
  type ISupplementRegistryRow,
} from '../../../utils/payrollRegistries';
import { refreshSalaryModeQueries } from '../../../utils/salaryModeCache';

/** ↺ «Вернуть» (миграция 419) — только у разовой доплаты: плановую снимают новой версией периода. */
export const canRestoreSupplementRow = (row: ISupplementRegistryRow): boolean => (
  row.supplement?.kind === 'one_time' && row.supplement.id !== null && canEditSupplement(row.supplement)
);

/**
 * 🗑 «Убрать» и перечитывание на вкладках «Доплаты» («Доплата за месяц», «Плановые доплаты», «Квартира»): одна логика.
 * Плановая (любой период, по id строки журнала) — убрать с 1-го числа текущего месяца (период закрывается, прошлые
 * месяцы остаются) или снять ошибочную. Разовая — удалить. Квартира — окно «Дата выезда» (housingCheckout; деньги
 * по дням, миграция 339) или удалить не начавшееся / прошедшее проживание. busyKey — ключ строки, которая сейчас
 * убирается (supplementRowKey / housingRowKey; в «Доплате за месяц» у квартиры — ключ нажатой строки месяца).
 */
export const useSupplementRemoval = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  /** Квартира, из которой выселяют, — окно «Дата выезда» открыто. */
  const [housingCheckout, setHousingCheckout] = useState<IHousingAllowanceRow | null>(null);

  // Плановая — та же, что в окне сотрудника: префикс перечитывает и список «Расчётов», и окно, и таблицы «Справочника»;
  // доплаты входят и в «К выплате» «Свода» и «Табеля → Зарплата».
  const refreshSupplements = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: PAYROLL_TERMS_PREFIX }),
    queryClient.invalidateQueries({ queryKey: [PAYROLL_SUMMARY_KEYS.months[0]] }),
    queryClient.invalidateQueries({ queryKey: TIMESHEET_SALARY_KEY_PREFIX }),
  ]);
  // Квартира — ещё и вкладка кадров «Проживание».
  const refreshHousing = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: PAYROLL_TERMS_PREFIX }),
    queryClient.invalidateQueries({ queryKey: DORMITORY_STAYS_KEY }),
  ]);

  const run = async (key: string, action: () => Promise<void>, refresh: () => Promise<unknown>) => {
    setBusyKey(key);
    try {
      await action();
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось убрать');
    } finally {
      setBusyKey(null);
      void refresh();
    }
  };

  const removeSupplement = async (row: IPayrollSupplementRow) => {
    if (busyKey !== null || !canEditSupplement(row)) return;
    const removal = plannedRemoval(row, moscowTodayIso());
    let question: string;
    if (removal?.action === 'close') {
      question = `Убрать плановую доплату у ${row.full_name} с ${formatDate(removal.cutoff)}? `
        + `Период ${formatDate(row.date_from)} – ${formatDate(removal.dateTo)} останется в истории.`;
    } else if (row.kind === 'planned') {
      question = `Снять плановую доплату у ${row.full_name} (${supplementPeriod(row)})?`;
    } else {
      question = `Удалить разовую доплату у ${row.full_name} за ${supplementPeriod(row)}?`;
    }
    if (!window.confirm(question)) return;
    await run(supplementRowKey(row), async () => {
      if (removal?.action === 'close' && row.date_from !== null) {
        const fields = { amount: Number(row.amount), date_from: row.date_from, date_to: removal.dateTo };
        if (row.id !== null) await payrollRegistryService.updatePlannedPeriod(row.id, fields);
        else await payrollRegistryService.setPlanned(row.employee_id, fields);
      } else if (row.kind === 'planned') {
        if (row.id !== null) await payrollRegistryService.removePlannedPeriod(row.id);
        else await payrollRegistryService.removePlanned(row.employee_id);
      } else if (row.id !== null) {
        await payrollRegistryService.removeOneTime(row.id);
      }
    }, refreshSupplements);
  };

  /**
   * ↺ «Вернуть» удалённую разовую (миграция 419): вопрос → запрос; такая же действующая — второй вопрос «Вернуть всё
   * равно?». После — всё, где видна сумма к выплате (листки, ЛК, счётчик): удаление их тоже меняло.
   */
  const restoreSupplement = async (row: IPayrollSupplementRow) => {
    const { id, deleted_at: stamp } = row;
    if (busyKey !== null || row.kind !== 'one_time' || id === null || !stamp) return;
    if (!window.confirm(oneTimeRestoreQuestion(row))) return;
    setBusyKey(supplementRowKey(row));
    try {
      const status: DocumentRestoreStatus | 'cancelled' = await runDocumentRestore(
        stamp,
        body => payrollRegistryService.restoreOneTime(id, body),
        duplicates => window.confirm(oneTimeDuplicateQuestion(row.full_name, duplicates)),
      );
      if (status === 'already_active') toast.info('Уже восстановлено');
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось вернуть');
    } finally {
      setBusyKey(null);
      void refreshSupplements();
      void refreshSalaryModeQueries(queryClient);
    }
  };

  /** key — ключ нажатой строки: одно проживание в «Доплате за месяц» — строка на каждый месяц. */
  const removeHousing = async (row: IHousingAllowanceRow, key = housingRowKey(row)) => {
    if (busyKey !== null) return;
    if (stayRemovalMode(row, moscowTodayIso()) === 'checkout') {
      setHousingCheckout(row);
      return;
    }
    if (!window.confirm(`Удалить ошибочную строку: ${row.full_name}, въезд ${formatDate(row.check_in)}?`)) return;
    await run(key, () => payrollRegistryService.removeHousing(row.id), refreshHousing);
  };

  /** Выезд из окна: въезд, ставка и адрес прежние; ошибка — в окне. */
  const checkoutHousing = async (checkOut: string) => {
    const row = housingCheckout;
    if (!row) return;
    try {
      await payrollRegistryService.updateHousing(row.id, {
        check_in: row.check_in, check_out: checkOut, amount: Number(row.amount), address: row.address,
      });
    } finally {
      void refreshHousing();
    }
  };

  return {
    busyKey,
    removeSupplement,
    restoreSupplement,
    removeHousing,
    refreshSupplements,
    refreshHousing,
    housingCheckout,
    closeHousingCheckout: () => setHousingCheckout(null),
    checkoutHousing,
  };
};
