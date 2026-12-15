import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import type { IPlannedDeduction, IPlannedDeductionApi, IStaffDeduction } from '../../../services/staffDeductionService';
import { isDistributionRow } from '../../../utils/deductionDistribution';
import { invalidateDeductionQueries } from '../../../utils/deductionQueries';
import {
  plannedRestoreQuestion,
  runDocumentRestore,
  staffDuplicateQuestion,
  staffRestoreQuestion,
  type DocumentRestoreStatus,
  type IDocumentRestoreBody,
} from '../../../utils/documentRestore';
import type { IDeductionMonthRow } from '../../../utils/plannedDeductionTable';
import { refreshSalaryModeQueries } from '../../../utils/salaryModeCache';

/** ↺ у строки «Удержаний за месяц»: удалённая строка участка (миграция 404) возвращается только документом — без ↺. */
export const canRestoreMonthRow = (row: IDeductionMonthRow): boolean => (
  row.can_edit && !(row.staff !== undefined && isDistributionRow(row.staff))
);

interface IDeductionRestoreOptions {
  restoreStaff: (id: number, body: IDocumentRestoreBody) => Promise<DocumentRestoreStatus>;
  planned: Pick<IPlannedDeductionApi, 'restore'>;
  /** Строка, над которой идёт действие (общая с 🗑 таблицы): пока она есть, ↺ не нажимается. */
  busyKey: string | null;
  setBusyKey: (key: string | null) => void;
}

/**
 * ↺ «Вернуть» удалённое удержание (миграция 419) — разовое и плановое (в «Удержаниях за месяц» плановое возвращается
 * целиком, весь период). Вопрос → запрос; такое же действующее разовое — второй вопрос «Вернуть всё равно?». После —
 * перечитать всё, где видны удержания, и экраны с суммой к выплате (листки, ЛК, счётчик).
 */
export const useDeductionRestore = ({ restoreStaff, planned, busyKey, setBusyKey }: IDeductionRestoreOptions) => {
  const toast = useToast();
  const queryClient = useQueryClient();

  const run = async (key: string, question: string, restore: () => Promise<DocumentRestoreStatus | 'cancelled'>) => {
    if (busyKey !== null || !window.confirm(question)) return;
    setBusyKey(key);
    try {
      if (await restore() === 'already_active') toast.info('Уже восстановлено');
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось вернуть');
    } finally {
      setBusyKey(null);
      void invalidateDeductionQueries(queryClient);
      void refreshSalaryModeQueries(queryClient);
    }
  };

  const restoreStaffRow = (row: IStaffDeduction, key: string) => {
    const stamp = row.deleted_at;
    if (!stamp) return;
    void run(key, staffRestoreQuestion(row), () => runDocumentRestore(
      stamp,
      body => restoreStaff(row.id, body),
      duplicates => window.confirm(staffDuplicateQuestion(row.full_name, duplicates)),
    ));
  };

  const restorePlannedRow = (row: IPlannedDeduction, key: string) => {
    const stamp = row.deleted_at;
    if (!stamp) return;
    // У планового подтверждения дубля нет: пересечение с действующим — отказ сервера с указанием, с каким.
    void run(key, plannedRestoreQuestion(row), () => planned.restore(row.id, { expected_deleted_at: stamp }));
  };

  const restoreMonthRow = (row: IDeductionMonthRow) => {
    if (row.planned) restorePlannedRow(row.planned, row.key);
    else if (row.staff) restoreStaffRow(row.staff, row.key);
  };

  return { restoreMonthRow, restorePlannedRow };
};
