import { useId, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import {
  PAYOUTS_1C_KEYS,
  payroll1cPayoutsService,
  type IPayoutJournalDoc,
  type IPayoutReconcileRow,
} from '../../services/payroll1cPayoutsService';
import { formatDate, formatMonthLabel } from '../../utils/formatMoney';
import {
  formatMskDateTime,
  isReconcileProblem,
  RECONCILE_COLUMNS,
  RECONCILE_STATUS_LABELS,
  reconcileMoney,
  reconcileRowDoc,
  reconcileSearchText,
  reconcileTotals,
  reconcileVerdict,
} from '../../utils/payroll1cReconcile';
import { buildExportTable, type ITableView } from '../../utils/tableView';
import { DateInput } from '../ui/DateInput';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import { Payroll1cDocumentModal } from './Payroll1cDocumentModal';
import { Payroll1cReconcileRowModal } from './Payroll1cReconcileRowModal';
import { PayrollRegistryModal } from './registry/PayrollRegistryModal';
import styles from './Payroll1cReconcile.module.css';

interface IPayroll1cReconcileModalProps {
  /** Месяц при открытии (YYYY-MM). */
  initialMonth: string;
  /** Месяцы журнала (по возрастанию). */
  monthOptions: string[];
  /** Виды ведомостей журнала — подсказки поля «Вид» в окне ведомости. */
  methodOptions: readonly string[];
  onClose: () => void;
  onOpenEmployee?: (employeeId: number, month: string) => void;
}

/** Строки уже упорядочены сервером: сначала то, что разобрать. */
const RECONCILE_VIEW: ITableView = { sort: '', dir: 'asc', filters: {} };
const rowKey = (row: IPayoutReconcileRow): string => row.guid ?? `doc-${row.document_id ?? row.doc_number}`;
const rowLabel = (row: IPayoutReconcileRow): string => `Ведомость № ${row.doc_number || '—'}`;
const sendExport = payroll1cPayoutsService.exportReconcile;
const cellRenderers = {
  status: (row: IPayoutReconcileRow) => (
    <span className={styles.status} data-status={row.status}>{RECONCILE_STATUS_LABELS[row.status]}</span>
  ),
};

/**
 * «Ведомости 1С» → «Сверка с 1С» (миграция 395): что 1С прислала по API за месяц (последняя присылка каждой ведомости)
 * и что лежит в ФОТ. «Присланы с» — дата полной повторной отправки месяца: ведомость ФОТ, которую 1С с неё не
 * присылала, — «1С не прислала» (её можно снять). Сверху — вывод: сходится ли число и сумма ведомостей. Клик по
 * строке — реквизиты 1С и ФОТ, «Открыть ведомость», «Снять — нет в 1С».
 */
export const Payroll1cReconcileModal: FC<IPayroll1cReconcileModalProps> = ({
  initialMonth, monthOptions, methodOptions, onClose, onOpenEmployee,
}) => {
  const monthLabelId = useId();
  const [month, setMonth] = useState(initialMonth);
  const [since, setSince] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [selected, setSelected] = useState<IPayoutReconcileRow | null>(null);
  const [openedDoc, setOpenedDoc] = useState<IPayoutJournalDoc | null>(null);
  const sinceValid = since === '' || /^\d{4}-\d{2}-\d{2}$/.test(since);
  const query = useQuery({
    queryKey: PAYOUTS_1C_KEYS.reconcile(month, since),
    queryFn: ({ signal }) => payroll1cPayoutsService.reconcile(month, since, signal),
    enabled: sinceValid,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const data = query.data;
  const verdict = data ? reconcileVerdict(data.summary) : null;
  const monthText = formatMonthLabel(month);
  const sinceText = since ? `с ${formatDate(since)}` : 'весь журнал приёма';
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IPayoutReconcileRow>, totals?: Readonly<Record<string, string | number | null>>) => buildExportTable({
      title: `Сверка с 1С · ${monthText}`,
      subtitle: `Присланы ${sinceText}`,
      fileName: `Сверка ведомостей 1С ${monthText}`,
      columns: RECONCILE_COLUMNS,
      rows,
      isMuted: row => !isReconcileProblem(row.status) && row.status !== 'ok',
      totals,
    }),
    [monthText, sinceText],
  );
  const openDocument = selected ? reconcileRowDoc(selected) : null;

  return (
    <PayrollRegistryModal
      title={`Сверка с 1С · ${monthText}`}
      onClose={onClose}
      closeOnEscape={!filterOpen && selected === null && openedDoc === null}
      backLabel="Назад к ведомостям"
    >
      <div className={styles.controls}>
        <div className={styles.field}>
          <span id={monthLabelId} className={styles.label}>Месяц</span>
          <MonthSelect value={month} options={monthOptions} onChange={setMonth} labelledBy={monthLabelId} className={styles.monthInput} />
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Присланы с</span>
          <DateInput value={since} onChange={setSince} className={styles.dateInput} />
        </div>
        {since !== '' && (
          <button type="button" className={styles.linkButton} onClick={() => setSince('')}>Весь журнал</button>
        )}
      </div>

      {data && verdict && (
        <div className={styles.summary} role="status">
          <p className={styles.verdict} data-ok={verdict.ok}>{verdict.text}</p>
          <p className={styles.summaryLine}>
            1С прислала: {data.summary.sent} на {reconcileMoney(data.summary.sent_amount)}
            {data.summary.sent_inactive > 0 && ` · снятых и помеченных: ${data.summary.sent_inactive}`}
            {' · '}в ФОТ: {data.summary.fot} на {reconcileMoney(data.summary.fot_amount)}
            {data.summary.not_api > 0 && ` · не по API: ${data.summary.not_api} на ${reconcileMoney(data.summary.not_api_amount)}`}
          </p>
          {data.summary.parse_errors > 0 && (
            <p className={styles.summaryWarn}>
              XML не разобран: {data.summary.parse_errors} (последний {formatMskDateTime(data.summary.last_parse_error_at)}) — ведомостей
              из этих присылок не видно
            </p>
          )}
        </div>
      )}

      <RegistryPanel
        label={`Сверка с 1С · ${monthText}`}
        columns={RECONCILE_COLUMNS}
        rows={data?.rows}
        isLoading={sinceValid && query.isPending}
        isError={query.isError}
        onRetry={() => { void query.refetch(); }}
        rowKey={rowKey}
        rowLabel={rowLabel}
        searchText={reconcileSearchText}
        searchPlaceholder="Поиск по № или пояснению..."
        initialView={RECONCILE_VIEW}
        buildExport={buildExport}
        sendExport={sendExport}
        totals={reconcileTotals}
        cellRenderers={cellRenderers}
        onRowClick={setSelected}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />

      {selected && (
        <Payroll1cReconcileRowModal
          row={selected}
          month={month}
          since={since}
          canEdit={data?.can_edit ?? false}
          onClose={() => setSelected(null)}
          onOpenDocument={openDocument ? () => {
            setOpenedDoc(openDocument);
            setSelected(null);
          } : undefined}
        />
      )}
      {openedDoc && (
        <Payroll1cDocumentModal
          doc={openedDoc}
          canEdit={data?.can_edit ?? false}
          methodOptions={methodOptions}
          onClose={() => setOpenedDoc(null)}
          onOpenEmployee={onOpenEmployee}
        />
      )}
    </PayrollRegistryModal>
  );
};
