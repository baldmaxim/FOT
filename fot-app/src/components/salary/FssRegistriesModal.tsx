import { useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { FSS_KEYS, payrollFssService, type IFssRegistryListItem } from '../../services/payrollFssService';
import { formatPaidPeriod } from '../../utils/payrollPaid';
import {
  fssCancelledText,
  fssRegistriesTotals,
  fssRegistrySearchText,
  FSS_REGISTRY_COLUMNS,
  isCancelledFss,
} from '../../utils/payrollFss';
import { buildExportTable, type ITableView } from '../../utils/tableView';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import type { IRegistryRowTone } from '../ui/registry/RegistryTable';
import { FssRegistryDocumentModal } from './FssRegistryDocumentModal';
import { PayrollRegistryModal } from './registry/PayrollRegistryModal';
import styles from './Payroll1cJournal.module.css';

interface IFssRegistriesModalProps {
  /** Месяц при открытии — последний из выбранных на «Расчётах». */
  initialMonth: string;
  /** Месяцы «Расчётов» (по возрастанию) — к ним добавляются месяцы реестров. */
  monthOptions: readonly string[];
  onClose: () => void;
}

/** Как FSS_JOURNAL_MAX_MONTHS сервера. */
const MAX_MONTHS = 6;
const NO_REGISTRIES: IFssRegistryListItem[] = [];
const JOURNAL_VIEW: ITableView = { sort: 'registry_date', dir: 'desc', filters: {} };
const registryKey = (registry: IFssRegistryListItem): number => registry.id;
const registryLabel = (registry: IFssRegistryListItem): string => `Реестр № ${registry.registry_number}`;
const rowTone = (registry: IFssRegistryListItem): IRegistryRowTone | null => (
  isCancelledFss(registry) ? { tone: 'dismissed', hint: `${fssCancelledText(registry) ?? ''}: галочки не действуют` } : null
);

/**
 * «Справочник» → «Реестры ФСС»: реестры прямых выплат ФСС из 1С за выбранные месяцы — периода реестра или месяца
 * отражения отмеченных строк, как журнал ЗУП. Поиск — по номеру и ФИО строк, «Экспорт» — видимые строки. Снятые в 1С —
 * бледнее, в «Итого» не входят. Клик по реестру — его строки с галочкой «Отражать в ЗП». Права — как у «Ведомостей 1С»
 * (смотреть — весь штат; правка — правка «Расчётов» и весь штат): без них сервер ответит 403, окно покажет ошибку.
 */
export const FssRegistriesModal: FC<IFssRegistriesModalProps> = ({ initialMonth, monthOptions, onClose }) => {
  const [months, setMonths] = useState<string[]>(() => (initialMonth ? [initialMonth] : []));
  const [filterOpen, setFilterOpen] = useState(false);
  const [opened, setOpened] = useState<IFssRegistryListItem | null>(null);
  const capability = useQuery({
    queryKey: FSS_KEYS.capability,
    queryFn: ({ signal }) => payrollFssService.capability(signal),
  });
  const monthsQuery = useQuery({
    queryKey: FSS_KEYS.months,
    queryFn: ({ signal }) => payrollFssService.months(signal),
    enabled: capability.data?.can_view === true,
  });
  const options = useMemo(
    () => [...new Set([...monthOptions, ...(monthsQuery.data ?? []), ...months])].sort(),
    [monthOptions, monthsQuery.data, months],
  );
  const tooMany = months.length > MAX_MONTHS;
  const canView = capability.data?.can_view === true;
  const query = useQuery({
    queryKey: FSS_KEYS.registries(months),
    queryFn: ({ signal }) => payrollFssService.registries(months, signal),
    enabled: canView && months.length > 0 && !tooMany,
    // Общий клиент не перезапрашивает при монтировании (App.tsx): окно — всегда свежие реестры.
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const period = formatPaidPeriod(months);
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IFssRegistryListItem>, totals?: Readonly<Record<string, string | number | null>>) => buildExportTable({
      title: 'Реестры ФСС',
      subtitle: period,
      fileName: `Реестры ФСС ${period}`,
      columns: FSS_REGISTRY_COLUMNS,
      rows,
      isMuted: isCancelledFss,
      totals,
    }),
    [period],
  );
  const denied = capability.data !== undefined && !canView;

  return (
    <PayrollRegistryModal
      title={`Реестры ФСС · ${period}`}
      onClose={onClose}
      closeOnEscape={!filterOpen && opened === null}
    >
      <div className={styles.docInfo}>
        <p className={styles.docLine}>
          Прямые выплаты СФР по больничным из 1С. Из «Остатка к выплате» вычитаются только строки с галочкой «Отражать
          в ЗП» — в месяце отражения.
        </p>
        {tooMany && <p className={styles.warn} role="status">Выберите не больше {MAX_MONTHS} месяцев.</p>}
        {denied && (
          <p className={styles.warn} role="status">Реестры ФСС доступны только при доступе ко всему штату.</p>
        )}
      </div>
      <RegistryPanel
        label="Реестры ФСС"
        columns={FSS_REGISTRY_COLUMNS}
        rows={tooMany || denied ? NO_REGISTRIES : query.data}
        isLoading={capability.isPending || (canView && !tooMany && months.length > 0 && query.isPending)}
        isError={capability.isError || query.isError}
        onRetry={() => { void (capability.isError ? capability.refetch() : query.refetch()); }}
        rowKey={registryKey}
        rowLabel={registryLabel}
        searchText={fssRegistrySearchText}
        fioSearch
        searchPlaceholder="Поиск по № или ФИО..."
        initialView={JOURNAL_VIEW}
        months={{ value: months, options, onChange: setMonths }}
        buildExport={buildExport}
        sendExport={payrollFssService.exportTable}
        totals={fssRegistriesTotals}
        rowTone={rowTone}
        onRowClick={setOpened}
        raisedFilters
        onFilterOpenChange={setFilterOpen}
      />
      {opened && (
        <FssRegistryDocumentModal
          registry={opened}
          canEdit={capability.data?.can_edit === true}
          onClose={() => setOpened(null)}
        />
      )}
    </PayrollRegistryModal>
  );
};
