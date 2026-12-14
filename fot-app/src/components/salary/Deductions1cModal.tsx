import { useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import {
  DEDUCTIONS_1C_KEYS,
  payrollDeductions1cService,
  type IDeductions1cJournalLine,
} from '../../services/payrollDeductions1cService';
import { FSS_KEYS, payrollFssService } from '../../services/payrollFssService';
import { formatAccrualMonthLabel } from '../../utils/payrollAccruals';
import { payoutOrganizationLabel } from '../../utils/payroll1cJournal';
import {
  DEDUCTION_1C_ISSUE_LABELS,
  DEDUCTIONS_1C_COLUMNS,
  deductions1cSearchText,
  deductions1cTotals,
  isDeduction1cProblem,
} from '../../utils/payrollDeductions1c';
import { formatPaidPeriod } from '../../utils/payrollPaid';
import { buildExportTable, type ITableView } from '../../utils/tableView';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import { PayrollRegistryModal } from './registry/PayrollRegistryModal';
import styles from './Payroll1cJournal.module.css';

interface IDeductions1cModalProps {
  /** Месяц при открытии — последний из выбранных на «Расчётах». */
  initialMonth: string;
  /** Месяцы «Расчётов» (по возрастанию) — к ним добавляются месяцы снимков. */
  monthOptions: readonly string[];
  onClose: () => void;
}

/** Как DEDUCTIONS_JOURNAL_MAX_MONTHS сервера. */
const MAX_MONTHS = 6;
/** Сколько сотрудников с препятствиями назвать над таблицей; остальные — числом. */
const BLOCKED_NAMED = 5;
const NO_LINES: IDeductions1cJournalLine[] = [];
const JOURNAL_VIEW: ITableView = { sort: 'full_name', dir: 'asc', filters: {} };
const lineKey = (line: IDeductions1cJournalLine): number => line.line_id;
const lineLabel = (line: IDeductions1cJournalLine): string => line.full_name ?? line.full_name_1c ?? 'Строка 1С';
const dateTime = (iso: string): string => new Date(iso).toLocaleString('ru-RU', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * «Справочник» → «Удержания 1С» (миграция 413), только чтение: займ, исполнительный документ, третье лицо и банковские
 * издержки, присланные 1С за выбранные месяцы. У строки — учтена ли она в «Остатке к выплате» или почему нет; над
 * таблицей — снимки организаций (версия, когда пришёл), подключённые организации без снимка и сотрудники, чей остаток
 * удержания блокируют (дубль с удержанием ФОТ, «прочее»). Права — как у «Реестров ФСС» (весь штат).
 */
export const Deductions1cModal: FC<IDeductions1cModalProps> = ({ initialMonth, monthOptions, onClose }) => {
  const [months, setMonths] = useState<string[]>(() => (initialMonth ? [initialMonth] : []));
  const [filterOpen, setFilterOpen] = useState(false);
  const capability = useQuery({
    queryKey: FSS_KEYS.capability,
    queryFn: ({ signal }) => payrollFssService.capability(signal),
  });
  const canView = capability.data?.can_view === true;
  const monthsQuery = useQuery({
    queryKey: DEDUCTIONS_1C_KEYS.months,
    queryFn: ({ signal }) => payrollDeductions1cService.months(signal),
    enabled: canView,
  });
  const options = useMemo(
    () => [...new Set([...monthOptions, ...(monthsQuery.data ?? []), ...months])].sort(),
    [monthOptions, monthsQuery.data, months],
  );
  const tooMany = months.length > MAX_MONTHS;
  const query = useQuery({
    queryKey: DEDUCTIONS_1C_KEYS.journal(months),
    queryFn: ({ signal }) => payrollDeductions1cService.journal(months, signal),
    enabled: canView && months.length > 0 && !tooMany,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const period = formatPaidPeriod(months);
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IDeductions1cJournalLine>, totals?: Readonly<Record<string, string | number | null>>) => buildExportTable({
      title: 'Удержания 1С',
      subtitle: period,
      fileName: `Удержания 1С ${period}`,
      columns: DEDUCTIONS_1C_COLUMNS,
      rows,
      totals,
    }),
    [period],
  );
  const denied = capability.data !== undefined && !canView;
  const journal = query.data;
  const problems = (journal?.lines ?? []).filter(isDeduction1cProblem).length;
  const blocked = journal?.blocked ?? [];
  const blockedText = blocked.slice(0, BLOCKED_NAMED)
    .map(item => `${item.full_name ?? `ID ${item.employee_id}`} — ${item.issues.map(issue => DEDUCTION_1C_ISSUE_LABELS[issue]).join(', ')}`)
    .join('; ');

  return (
    <PayrollRegistryModal title={`Удержания 1С · ${period}`} onClose={onClose} closeOnEscape={!filterOpen}>
      <div className={styles.docInfo}>
        <p className={styles.docLine}>
          Займ, исполнительный документ, удержание в пользу третьего лица и банковские издержки, удержанные 1С при выплате.
          С ноября 2026 строки «в остатке» вычитаются из «Остатка к выплате»; «Сумма» не меняется.
        </p>
        {(journal?.snapshots ?? []).map(snapshot => (
          <p key={`${snapshot.month}-${snapshot.organization_inn}`} className={styles.docLine}>
            {formatAccrualMonthLabel(snapshot.month, true)} · {payoutOrganizationLabel(snapshot.organization_inn)}: версия {snapshot.version},
            {' '}строк {snapshot.rows_count}, получено {dateTime(snapshot.received_at)}
          </p>
        ))}
        {(journal?.missing_organizations ?? []).map(item => (
          <p key={`${item.month}-${item.organization_inn}`} className={styles.warn} role="status">
            {formatAccrualMonthLabel(item.month, true)} · {payoutOrganizationLabel(item.organization_inn)}: удержаний из 1С нет —
            остатки сотрудников организации не отдаются
          </p>
        ))}
        {blocked.length > 0 && (
          <p className={styles.warn} role="status">
            Остаток не отдаётся: {blockedText}{blocked.length > BLOCKED_NAMED ? ` и ещё ${blocked.length - BLOCKED_NAMED}` : ''}
          </p>
        )}
        {problems > 0 && <p className={styles.warn} role="status">Не учтено строк: {problems} — причина в столбце «Учёт».</p>}
        {tooMany && <p className={styles.warn} role="status">Выберите не больше {MAX_MONTHS} месяцев.</p>}
        {denied && <p className={styles.warn} role="status">Удержания 1С доступны только при доступе ко всему штату.</p>}
      </div>
      <RegistryPanel
        label="Удержания 1С"
        columns={DEDUCTIONS_1C_COLUMNS}
        rows={tooMany || denied ? NO_LINES : journal?.lines}
        isLoading={capability.isPending || (canView && !tooMany && months.length > 0 && query.isPending)}
        isError={capability.isError || query.isError}
        onRetry={() => { void (capability.isError ? capability.refetch() : query.refetch()); }}
        rowKey={lineKey}
        rowLabel={lineLabel}
        searchText={deductions1cSearchText}
        fioSearch
        searchPlaceholder="Поиск по ФИО или ID..."
        initialView={JOURNAL_VIEW}
        months={{ value: months, options, onChange: setMonths }}
        buildExport={buildExport}
        sendExport={payrollDeductions1cService.exportTable}
        totals={deductions1cTotals}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />
    </PayrollRegistryModal>
  );
};
