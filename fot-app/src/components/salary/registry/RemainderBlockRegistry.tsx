import { useMemo, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useRegistryMonths } from '../../../hooks/useRegistryMonths';
import { payrollRegistryService } from '../../../services/payrollRegistryService';
import {
  payrollRemainderBlocksService,
  refreshRemainderBlockQueries,
  REMAINDER_BLOCKS_KEYS,
  type IRemainderBlock,
} from '../../../services/payrollRemainderBlocksService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { stopInMonths } from '../../../utils/payrollRegistries';
import {
  buildRemainderBlockExport,
  REMAINDER_BLOCK_COLUMNS,
  remainderBlockRemovalQuestion,
} from '../../../utils/payrollRemainderBlocks';
import { RegistryPanel } from '../../ui/registry/RegistryPanel';
import { PayrollRegistryModal } from './PayrollRegistryModal';
import { RemainderBlockForm } from './RemainderBlockForm';

interface IRemainderBlockRegistryProps {
  onClose: () => void;
}

type EditorState = { mode: 'add' } | { mode: 'edit'; row: IRemainderBlock } | null;

const sendExport = payrollRegistryService.exportTable('remainder-blocks');
const rowKey = (row: IRemainderBlock): number => row.id;
const rowName = (row: IRemainderBlock): string => row.full_name;

/**
 * «Справочник» → «Блокировка премии» (миграция 420): кому 1С не отдаёт «Остаток к выплате» в месяцы периода.
 * Показываются блоки, задевающие выбранные месяцы. ✎ — месяцы и причина, 🗑 — снять блок. Право правки — как у «К
 * выплате» (can_edit в ответе списка); кнопку в «Справочнике» видят только они.
 */
export const RemainderBlockRegistry: FC<IRemainderBlockRegistryProps> = ({ onClose }) => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [filterOpen, setFilterOpen] = useState(false);
  const [editor, setEditor] = useState<EditorState>(null);
  const [busyKey, setBusyKey] = useState<number | null>(null);
  const months = useRegistryMonths();

  const query = useQuery({
    queryKey: REMAINDER_BLOCKS_KEYS.all,
    queryFn: ({ signal }) => payrollRemainderBlocksService.list(signal),
    staleTime: 0,
  });
  const canEdit = query.data?.canEdit === true;
  const rows = useMemo(() => query.data?.rows.filter(row => stopInMonths(row, months.value)), [query.data, months.value]);
  const defaultMonthFrom = [...months.value].sort()[0] ?? moscowTodayIso().slice(0, 7);

  const refresh = () => refreshRemainderBlockQueries(queryClient);

  const handleDelete = async (row: IRemainderBlock) => {
    if (busyKey !== null || !window.confirm(remainderBlockRemovalQuestion(row))) return;
    setBusyKey(row.id);
    try {
      await payrollRemainderBlocksService.remove(row.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) toast.info('Блок уже снят');
      else toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось снять');
    } finally {
      setBusyKey(null);
      void refresh();
    }
  };

  return (
    <PayrollRegistryModal title="Блокировка премии" onClose={onClose} closeOnEscape={!filterOpen && !editor}>
      <RegistryPanel
        label="Блокировка премии"
        columns={REMAINDER_BLOCK_COLUMNS}
        rows={rows}
        isLoading={query.isLoading}
        isError={query.isError}
        onRetry={() => { void query.refetch(); }}
        rowKey={rowKey}
        rowLabel={rowName}
        searchText={rowName}
        fioSearch
        buildExport={buildRemainderBlockExport}
        sendExport={sendExport}
        months={months}
        onAdd={canEdit ? () => setEditor({ mode: 'add' }) : undefined}
        onEdit={canEdit ? row => setEditor({ mode: 'edit', row }) : undefined}
        onDelete={canEdit ? row => { void handleDelete(row); } : undefined}
        deleteLabel="Снять"
        busyKey={busyKey}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />

      {editor && (
        <RemainderBlockForm
          row={editor.mode === 'edit' ? editor.row : undefined}
          defaultMonthFrom={defaultMonthFrom}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
    </PayrollRegistryModal>
  );
};
