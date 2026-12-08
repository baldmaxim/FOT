import { useMemo, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useRegistryMonths } from '../../../hooks/useRegistryMonths';
import {
  PAYROLL_REGISTRY_KEYS,
  payrollRegistryService,
  type ISalaryByDays,
} from '../../../services/payrollRegistryService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  buildSalaryByDaysExport,
  SALARY_BY_DAYS_COLUMNS,
  SALARY_BY_DAYS_FIRST_MONTH,
  salaryByDaysRemoval,
  salaryByDaysRemovalQuestion,
  stopInMonths,
} from '../../../utils/payrollRegistries';
import { refreshSalaryModeQueries } from '../../../utils/salaryModeCache';
import { RegistryPanel } from '../../ui/registry/RegistryPanel';
import { PayrollRegistryModal } from './PayrollRegistryModal';
import { SalaryByDaysForm } from './SalaryByDaysForm';

interface ISalaryByDaysRegistryProps {
  /** Право правки «Справочника» (/salary/terms или /salary/payments). */
  canEdit: boolean;
  onClose: () => void;
}

type EditorState = { mode: 'add' } | { mode: 'edit'; row: ISalaryByDays } | null;

const sendExport = payrollRegistryService.exportTable('salary-by-days');
const rowKey = (row: ISalaryByDays): number => row.id;
const rowName = (row: ISalaryByDays): string => row.full_name;
const canEditRow = (row: ISalaryByDays): boolean => row.can_edit;

/**
 * «Справочник» → «Расчёты по дням» (миграция 400): кому оклад считать по дням, как до ноября 2026, а не по часам
 * табеля. Период — целыми месяцами «с — по» (все периоды — история; показываются задевающие выбранные месяцы).
 * 🗑: идущий период закрывается прошлым месяцем (с текущего — снова по часам), не начавшийся удаляется, прошлый —
 * удаляется как история с предупреждением (его месяцы пересчитаются по часам).
 */
export const SalaryByDaysRegistry: FC<ISalaryByDaysRegistryProps> = ({ canEdit, onClose }) => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [filterOpen, setFilterOpen] = useState(false);
  const [editor, setEditor] = useState<EditorState>(null);
  const [busyKey, setBusyKey] = useState<number | null>(null);
  const months = useRegistryMonths();

  const query = useQuery({
    queryKey: PAYROLL_REGISTRY_KEYS.salaryByDays,
    queryFn: ({ signal }) => payrollRegistryService.listSalaryByDays(signal),
    staleTime: 0,
  });
  const rows = useMemo(() => query.data?.filter(row => stopInMonths(row, months.value)), [query.data, months.value]);
  // «С» при добавлении — самый ранний выбранный месяц, но не раньше ноября 2026 (раньше и так по дням).
  const earliest = [...months.value].sort()[0] ?? moscowTodayIso().slice(0, 7);
  const defaultMonthFrom = earliest < SALARY_BY_DAYS_FIRST_MONTH ? SALARY_BY_DAYS_FIRST_MONTH : earliest;

  // Режим меняет оклад во всех расчётах ФОТ: «Расчёты», табель, «Свод», листки, ЛК, счётчик.
  const refresh = () => refreshSalaryModeQueries(queryClient);

  const handleDelete = async (row: ISalaryByDays) => {
    if (busyKey !== null) return;
    const removal = salaryByDaysRemoval(row, moscowTodayIso());
    if (!window.confirm(salaryByDaysRemovalQuestion(row, removal))) return;
    setBusyKey(row.id);
    try {
      if (removal.action === 'close') {
        await payrollRegistryService.updateSalaryByDays(row.id, {
          month_from: row.date_from.slice(0, 7),
          month_to: removal.monthTo,
        });
      } else {
        await payrollRegistryService.removeSalaryByDays(row.id);
      }
    } catch (err) {
      // Строки уже нет (удалили повтором или в другом окне) — цель достигнута, список просто обновится.
      if (err instanceof ApiError && err.status === 404) toast.info('Строка уже удалена');
      else toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось убрать');
    } finally {
      setBusyKey(null);
      void refresh();
    }
  };

  return (
    <PayrollRegistryModal title="Расчёты по дням" onClose={onClose} closeOnEscape={!filterOpen && !editor}>
      <RegistryPanel
        label="Расчёты по дням"
        columns={SALARY_BY_DAYS_COLUMNS}
        rows={rows}
        isLoading={query.isLoading}
        isError={query.isError}
        onRetry={() => { void query.refetch(); }}
        rowKey={rowKey}
        rowLabel={rowName}
        searchText={rowName}
        fioSearch
        buildExport={buildSalaryByDaysExport}
        sendExport={sendExport}
        months={months}
        onAdd={canEdit ? () => setEditor({ mode: 'add' }) : undefined}
        onEdit={canEdit ? row => setEditor({ mode: 'edit', row }) : undefined}
        onDelete={canEdit ? row => { void handleDelete(row); } : undefined}
        deleteLabel="Убрать"
        canEditRow={canEditRow}
        busyKey={busyKey}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />

      {editor && (
        <SalaryByDaysForm
          row={editor.mode === 'edit' ? editor.row : undefined}
          defaultMonthFrom={defaultMonthFrom}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
    </PayrollRegistryModal>
  );
};
