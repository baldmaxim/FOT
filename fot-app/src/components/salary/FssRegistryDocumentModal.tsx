import { useCallback, useMemo, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import {
  FSS_KEYS,
  payrollFssService,
  type IFssLine,
  type IFssRegistry,
} from '../../services/payrollFssService';
import { formatDate } from '../../utils/formatMoney';
import { formatAccrualMonthLabel } from '../../utils/payrollAccruals';
import { payoutOrganizationLabel } from '../../utils/payroll1cJournal';
import {
  fssCancelledText,
  fssLinePayloadOf,
  fssLineSearchText,
  fssLinesTotals,
  fssReflectedTotal,
  fssTickBlockedReason,
  FSS_LINE_COLUMNS,
  invalidateFssQueries,
  isCancelledFss,
} from '../../utils/payrollFss';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { buildExportTable, type ITableView } from '../../utils/tableView';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import type { IRegistryRowTone } from '../ui/registry/RegistryTable';
import { FssLineForm } from './FssLineForm';
import { PayrollRegistryModal } from './registry/PayrollRegistryModal';
import journal from './Payroll1cJournal.module.css';
import styles from './FssRegistry.module.css';

interface IFssRegistryDocumentModalProps {
  /** Строка журнала: шапка видна сразу, строки догружаются. */
  registry: IFssRegistry;
  /** ✎, «Копировать», галочка и удаление копии: правка «Расчётов» и весь штат. */
  canEdit: boolean;
  onClose: () => void;
}

const LINES_VIEW: ITableView = { sort: '', dir: 'asc', filters: {} };
const lineKey = (line: IFssLine): number => line.id;
const lineName = (line: IFssLine): string => line.employee_name ?? line.full_name_1c;
const ORPHAN_TONE: IRegistryRowTone = {
  tone: 'dismissed',
  hint: 'Строки 1С этой копии больше нет (новая версия из 1С): копия только для истории, в зарплату не идёт',
};
const rowTone = (line: IFssLine): IRegistryRowTone | null => (line.orphan ? ORPHAN_TONE : null);
const isCopy = (line: IFssLine): boolean => line.line_kind === 'copy';
const canCopy = (line: IFssLine): boolean => !line.orphan;
const money = (amount: string): string => formatPaidAmount(Number(amount));

/** Окно строки: ✎ или «Копировать». */
type LineWindow = { line: IFssLine; mode: 'edit' | 'copy' };

/**
 * «Реестры ФСС» → реестр, как в ЗУП: строки 1С и копии ФОТ (копия — под своей строкой), галочка «Отражать в ЗП» прямо
 * в таблице, ✎ — даты, дни, суммы, месяц отражения, сотрудник строки 1С; «Копировать» — часть больничного отдельной
 * строкой; 🗑 — только у копии. Над таблицей — организация, период, итоги 1С и «В ЗП», версия 1С, предупреждения
 * последнего приёма (пока реестр после него не правили). Снятый в 1С — только просмотр, галочки не действуют.
 */
export const FssRegistryDocumentModal: FC<IFssRegistryDocumentModalProps> = ({ registry, canEdit, onClose }) => {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [filterOpen, setFilterOpen] = useState(false);
  const [lineWindow, setLineWindow] = useState<LineWindow | null>(null);
  const [busyLine, setBusyLine] = useState<number | null>(null);
  const query = useQuery({
    queryKey: FSS_KEYS.registry(registry.id),
    queryFn: ({ signal }) => payrollFssService.registry(registry.id, signal),
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const header = query.data ?? registry;
  const lines = query.data?.lines_list;
  const warnings = query.data?.warnings ?? [];
  const editable = canEdit && !isCancelledFss(header) && query.data !== undefined;
  // Пока реестр перечитывается после записи, ревизия может быть старой — галочки ждут.
  const ticksLocked = !editable || busyLine !== null || query.isFetching;
  const reflected = lines ? fssReflectedTotal(lines) : null;
  const title = `Реестр прямых выплат ФСС № ${header.registry_number} от ${formatDate(header.registry_date)}`;
  const subtitle = [
    payoutOrganizationLabel(header.organization_inn),
    `период ${formatAccrualMonthLabel(header.period_month, true)}`,
    `всего ${money(header.amount_gross)}`,
    `НДФЛ ${money(header.ndfl)}`,
    `к выплате ${money(header.amount)}`,
  ].join(' · ');

  const registryId = header.id;
  const revision = header.revision;
  const toggle = useCallback(async (line: IFssLine, next: boolean) => {
    setBusyLine(line.id);
    try {
      await payrollFssService.editLine(registryId, line.id, revision, fssLinePayloadOf(line, next));
      await invalidateFssQueries(queryClient);
      toast.success(next ? `Строка ${line.line_no} отражена в ЗП` : `Строка ${line.line_no}: галочка снята`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidateFssQueries(queryClient);
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить галочку');
    } finally {
      setBusyLine(null);
    }
  }, [registryId, revision, queryClient, toast]);

  const removeCopy = async (line: IFssLine) => {
    if (busyLine !== null) return;
    const counted = line.counted ? ` Её ${money(line.amount)} больше не вычитаются из «Остатка к выплате».` : '';
    if (!window.confirm(`Удалить копию строки ${line.root_line_no ?? ''} (${lineName(line)})?${counted}`)) return;
    setBusyLine(line.id);
    try {
      await payrollFssService.deleteCopy(header.id, line.id, header.revision);
      await invalidateFssQueries(queryClient);
      toast.success('Копия удалена');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidateFssQueries(queryClient);
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось удалить копию');
    } finally {
      setBusyLine(null);
    }
  };

  const cellRenderers = useMemo(() => ({
    reflect_in_salary: (line: IFssLine) => {
      const blocked = fssTickBlockedReason(line);
      // Галочку можно снять всегда (пока реестр правится), поставить — если строку можно отметить.
      const disabled = ticksLocked || (!line.reflect_in_salary && blocked !== null);
      const notCounted = line.reflect_in_salary && !line.counted;
      return (
        <label
          className={styles.tick}
          title={notCounted ? 'Галочка стоит, но не вычитается' : blocked ?? undefined}
          onClick={event => event.stopPropagation()}
        >
          <input
            type="checkbox"
            checked={line.reflect_in_salary}
            disabled={disabled}
            onChange={event => { if (!ticksLocked) void toggle(line, event.target.checked); }}
            aria-label={`Отражать в ЗП: строка ${line.line_no}, ${lineName(line)}`}
          />
          {notCounted && <span className={styles.tickNote}>не вычитается</span>}
        </label>
      );
    },
  }), [ticksLocked, toggle]);

  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IFssLine>, totals?: Readonly<Record<string, string | number | null>>) => buildExportTable({
      title,
      subtitle,
      fileName: `Реестр ФСС ${header.registry_number} от ${formatDate(header.registry_date)}`,
      columns: FSS_LINE_COLUMNS,
      rows,
      isMuted: line => line.orphan,
      totals,
    }),
    [title, subtitle, header.registry_number, header.registry_date],
  );

  return (
    <PayrollRegistryModal
      title={title}
      onClose={onClose}
      closeOnEscape={!filterOpen && lineWindow === null}
      backLabel="Назад к реестрам"
    >
      <div className={journal.docInfo}>
        <p className={journal.docLine}>
          {subtitle}
          {header.version !== null && ` · версия 1С ${header.version}`}
        </p>
        <p className={journal.docLine}>
          В ЗП: {reflected === null ? 'строк с галочкой нет — «Остаток к выплате» не меняется' : money(reflected)}
        </p>
        {warnings.map(warning => <p key={warning} className={journal.warn} role="status">⚠ {warning}</p>)}
        {isCancelledFss(header) && (
          <p className={journal.warn} role="status">
            {fssCancelledText(header)}: галочки реестра не действуют, правки нет.
          </p>
        )}
        {header.comment && <p className={journal.docComment}>{header.comment}</p>}
      </div>
      <RegistryPanel
        label={title}
        columns={FSS_LINE_COLUMNS}
        rows={lines}
        isLoading={query.isPending}
        isError={query.isError}
        onRetry={() => { void query.refetch(); }}
        rowKey={lineKey}
        rowLabel={lineName}
        searchText={fssLineSearchText}
        fioSearch
        initialView={LINES_VIEW}
        buildExport={buildExport}
        sendExport={payrollFssService.exportTable}
        totals={fssLinesTotals}
        cellRenderers={cellRenderers}
        rowTone={rowTone}
        onEdit={editable ? line => setLineWindow({ line, mode: 'edit' }) : undefined}
        onCopy={editable ? line => setLineWindow({ line, mode: 'copy' }) : undefined}
        canCopyRow={canCopy}
        onDelete={editable ? line => { void removeCopy(line); } : undefined}
        canDeleteRow={isCopy}
        busyKey={busyLine}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />
      {lineWindow && query.data && (
        <FssLineForm
          registryId={header.id}
          revision={header.revision}
          registryPeriod={header.period_month}
          line={lineWindow.line}
          mode={lineWindow.mode}
          onClose={() => setLineWindow(null)}
        />
      )}
    </PayrollRegistryModal>
  );
};
