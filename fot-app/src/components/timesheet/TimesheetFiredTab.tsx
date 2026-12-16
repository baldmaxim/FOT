import { useCallback, useMemo, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, X } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import {
  timesheetDismissal1cService,
  type DismissalSendOutcome,
  type IDismissalRow,
  type IDismissalUnit,
} from '../../services/timesheetDismissal1cService';
import { filterByFio } from '../../utils/fioSearch';
import { Button } from '../ui/Button';
import { SearchInput } from '../ui/SearchInput';
import { SearchableSelect } from '../ui/SearchableSelect';
import { FiredTimesheetGrid } from './FiredTimesheetGrid';
import { FiredTimesheetHistoryModal } from './FiredTimesheetHistoryModal';
import styles from './TimesheetFiredTab.module.css';

interface ITimesheetFiredTabProps {
  /** 'YYYY-MM'. Смена месяца пересоздаёт вкладку (key) — галочки не переезжают в другой месяц. */
  month: string;
}

type StateFilter = 'all' | 'not_sent' | 'waiting' | 'exported' | 'changed';

const FILTER_CHIPS: ReadonlyArray<{ value: Exclude<StateFilter, 'all'>; label: string }> = [
  { value: 'not_sent', label: 'Не отправлены' },
  { value: 'waiting', label: 'Ждут 1С' },
  { value: 'exported', label: 'Загружены в 1С' },
  { value: 'changed', label: 'Изменились' },
];

const NO_DEPARTMENT = '__none__';
const WAITING_REFETCH_MS = 60_000;
/** Сборка месяца тяжёлая (8–11 с на проде): по таймеру не перезапрашиваем, после отправки — invalidate. */
const VIEW_STALE_MS = 5 * 60_000;

const isWaiting = (row: IDismissalRow): boolean => row.state === 'sent' || row.state === 'fetched';

/** Шаги 1С из лёгкого опроса поверх строки «ждёт 1С»: та же редакция — обновить отметки и состояние. */
const withFreshUnit = (row: IDismissalRow, fresh: IDismissalUnit | undefined): IDismissalRow => {
  if (!fresh || !row.unit || !isWaiting(row) || fresh.revision !== row.unit.revision) return row;
  const state = fresh.acked_revision === fresh.revision ? 'exported' : fresh.first_fetched_at ? 'fetched' : 'sent';
  return { ...row, unit: fresh, state };
};

const matchesFilter = (row: IDismissalRow, filter: StateFilter): boolean => {
  if (filter === 'all') return true;
  if (filter === 'waiting') return row.state === 'sent' || row.state === 'fetched';
  return row.state === filter;
};

const departmentKey = (row: IDismissalRow): string => row.department_id ?? NO_DEPARTMENT;

const daysInMonthOf = (month: string): number => {
  const [year, monthNo] = month.split('-').map(Number);
  return new Date(year, monthNo, 0).getDate();
};

interface ISkipped {
  employee_id: number;
  full_name: string;
  reason: string;
}

/** Режим «Уволенные»: табели уволенных в месяце, выбор и отправка в 1С по API, шаги 1С. */
export const TimesheetFiredTab: FC<ITimesheetFiredTabProps> = ({ month }) => {
  const { profile, canEditPage } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();

  // Отправка отдаёт дни уволенного из табеля отдела — право то же, что у «Закрыть» при выгрузке.
  const canSend = canEditPage('/timesheet-hr') && (
    profile?.is_admin === true
    || profile?.role_code === 'hr'
    || canEditPage('/timesheet/lock-toggle')
  );

  const viewQuery = useQuery({
    queryKey: ['timesheet-dismissal-1c', month],
    queryFn: () => timesheetDismissal1cService.getMonth(month),
    staleTime: VIEW_STALE_MS,
  });
  const view = viewQuery.data;
  const hasWaiting = (view?.rows ?? []).some(isWaiting);
  // Пока 1С не загрузила отправленное — раз в минуту только шаги 1С, без сборки табелей.
  const statusQuery = useQuery({
    queryKey: ['timesheet-dismissal-1c-status', month],
    queryFn: () => timesheetDismissal1cService.getStatus(month),
    enabled: hasWaiting,
    // Всё дошло до «1С загрузила» — опрос останавливается.
    refetchInterval: query => {
      const units = query.state.data?.units;
      if (!units) return WAITING_REFETCH_MS;
      const byEmployee = new Map(units.map(item => [item.employee_id, item.unit]));
      return (view?.rows ?? []).some(row => isWaiting(withFreshUnit(row, byEmployee.get(row.employee_id))))
        ? WAITING_REFETCH_MS
        : false;
    },
    staleTime: 0,
  });
  const freshUnits = statusQuery.data;

  const [departmentFilter, setDepartmentFilter] = useState('');
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState<StateFilter>('all');
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [skipped, setSkipped] = useState<ISkipped[]>([]);
  const [historyRow, setHistoryRow] = useState<IDismissalRow | null>(null);

  const rows = useMemo(() => {
    const base = view?.rows ?? [];
    if (!freshUnits) return base;
    const byEmployee = new Map(freshUnits.units.map(item => [item.employee_id, item.unit]));
    return base.map(row => withFreshUnit(row, byEmployee.get(row.employee_id)));
  }, [view, freshUnits]);
  const sendAllowed = canSend && view?.api_ready === true && view.can_send_month;

  const isSelectable = useCallback(
    (row: IDismissalRow) => sendAllowed && (row.state === 'not_sent' || row.state === 'changed'),
    [sendAllowed],
  );

  const departmentOptions = useMemo(() => {
    const byDepartment = new Map<string, { name: string; count: number }>();
    for (const row of rows) {
      const key = departmentKey(row);
      const entry = byDepartment.get(key) ?? { name: row.department_name || 'Без отдела', count: 0 };
      entry.count += 1;
      byDepartment.set(key, entry);
    }
    return [...byDepartment.entries()]
      .sort((a, b) => a[1].name.localeCompare(b[1].name, 'ru'))
      .map(([value, entry]) => ({ value, label: `${entry.name} (${entry.count})` }));
  }, [rows]);

  // Отдел и ФИО сужают список, счётчики считают по суженному — цифры совпадают с тем, что на экране.
  const scopedRows = useMemo(() => {
    const byDepartment = departmentFilter ? rows.filter(row => departmentKey(row) === departmentFilter) : rows;
    return filterByFio(byDepartment, row => row.full_name, search);
  }, [rows, departmentFilter, search]);

  const counts = useMemo(() => {
    const result: Record<Exclude<StateFilter, 'all'>, number> = { not_sent: 0, waiting: 0, exported: 0, changed: 0 };
    for (const row of scopedRows) {
      for (const chip of FILTER_CHIPS) {
        if (matchesFilter(row, chip.value)) result[chip.value] += 1;
      }
    }
    return result;
  }, [scopedRows]);

  const visibleRows = useMemo(
    () => scopedRows.filter(row => matchesFilter(row, stateFilter)),
    [scopedRows, stateFilter],
  );

  // После обновления строка могла стать неотправляемой (уже ушла) — в счёт и отправку берём только отправляемые.
  const sendableSelected = useMemo(
    () => rows.filter(row => selectedIds.has(row.employee_id) && isSelectable(row)),
    [rows, selectedIds, isSelectable],
  );
  const visibleSelectable = useMemo(() => visibleRows.filter(isSelectable), [visibleRows, isSelectable]);

  const toggleRow = useCallback((employeeId: number) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  }, []);

  const selectAllVisible = () => {
    setSelectedIds(prev => new Set([...prev, ...visibleSelectable.map(row => row.employee_id)]));
  };

  const clearSelection = () => setSelectedIds(new Set());

  const handleSend = async () => {
    const ids = sendableSelected.map(row => row.employee_id);
    if (ids.length === 0 || progress) return;
    const names = new Map(rows.map(row => [row.employee_id, row.full_name]));
    const outcomes: DismissalSendOutcome[] = [];
    setSkipped([]);
    setProgress({ done: 0, total: ids.length });
    try {
      let pending = ids;
      while (pending.length > 0) {
        const result = await timesheetDismissal1cService.send(month, pending);
        outcomes.push(...result.results);
        setProgress({ done: ids.length - result.remaining_ids.length, total: ids.length });
        // Сервер всегда обрабатывает хотя бы одну порцию; если нет — не крутимся вечно.
        if (result.remaining_ids.length >= pending.length) break;
        pending = result.remaining_ids;
      }
      const sent = outcomes.filter(outcome => outcome.result === 'sent').length;
      const unchanged = outcomes.filter(outcome => outcome.result === 'unchanged').length;
      const skippedRows = outcomes.flatMap(outcome => (outcome.result === 'skipped'
        ? [{ employee_id: outcome.employee_id, full_name: names.get(outcome.employee_id) ?? `#${outcome.employee_id}`, reason: outcome.reason }]
        : []));
      setSkipped(skippedRows);
      const parts = [`Отправлено в 1С: ${sent}`];
      if (unchanged > 0) parts.push(`без изменений: ${unchanged}`);
      if (skippedRows.length > 0) parts.push(`не отправлено: ${skippedRows.length}`);
      if (sent + unchanged > 0) toast.success(parts.join(', '));
      else toast.warning(parts.join(', '));
      const done = new Set(outcomes.filter(outcome => outcome.result !== 'skipped').map(outcome => outcome.employee_id));
      setSelectedIds(prev => new Set([...prev].filter(id => !done.has(id))));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось отправить табели в 1С');
    } finally {
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: ['timesheet-dismissal-1c', month] });
      void queryClient.invalidateQueries({ queryKey: ['timesheet-dismissal-1c-status', month] });
    }
  };

  if (viewQuery.isLoading) {
    return <div className={styles.state}>Собираем табели уволенных за месяц…</div>;
  }
  if (viewQuery.isError || !view) {
    const message = viewQuery.error instanceof Error ? viewQuery.error.message : '';
    return <div className={styles.state}>Не удалось загрузить табели уволенных{message ? `: ${message}` : ''}</div>;
  }
  if (!view.available) {
    return (
      <div className={styles.notice}>
        До сентября 2026 уволенные выгружались в 1С вместе с табелем отдела — здесь их нет.
      </div>
    );
  }

  const sendHint = !canSend
    ? null
    : !view.api_ready
      ? '1С ещё не подключена к приёму табелей уволенных'
      : !view.can_send_month
        ? 'Отправка — за текущий месяц и три прошлых'
        : progress
          ? `Отправляем… ${progress.done} из ${progress.total}`
          : null;

  return (
    <div className={styles.tab}>
      <div className={styles.toolbar}>
        <div className={styles.deptSelect}>
          <SearchableSelect
            options={departmentOptions}
            value={departmentFilter}
            onChange={setDepartmentFilter}
            allLabel={`Все отделы (${rows.length})`}
            placeholder="Отдел"
            ariaLabel="Отдел"
          />
        </div>
        <div className={styles.search}>
          <SearchInput
            value={search}
            onValueChange={setSearch}
            placeholder="Поиск по ФИО…"
            aria-label="Поиск по ФИО"
            clearable
          />
        </div>
      </div>

      <div className={styles.toolbar}>
        <div className={styles.chips} role="group" aria-label="Состояние в 1С">
          {FILTER_CHIPS.map(chip => (
            <button
              key={chip.value}
              type="button"
              className={`${styles.chip}${stateFilter === chip.value ? ` ${styles.chipActive}` : ''}`}
              aria-pressed={stateFilter === chip.value}
              onClick={() => setStateFilter(prev => (prev === chip.value ? 'all' : chip.value))}
            >
              {chip.label} <span className={styles.chipCount}>{counts[chip.value]}</span>
            </button>
          ))}
        </div>
        {sendAllowed && (
          <div className={styles.selection}>
            <button type="button" className={styles.linkButton} onClick={selectAllVisible} disabled={visibleSelectable.length === 0}>
              Выбрать всех
            </button>
            <button type="button" className={styles.linkButton} onClick={clearSelection} disabled={selectedIds.size === 0}>
              Снять все
            </button>
            <span>Выбрано {sendableSelected.length}</span>
          </div>
        )}
      </div>

      {skipped.length > 0 && (
        <div className={styles.skipped} role="status">
          <div className={styles.skippedHead}>
            <span>Не отправлены ({skipped.length})</span>
            <button type="button" className={styles.linkButton} onClick={() => setSkipped([])} aria-label="Скрыть">
              <X size={16} aria-hidden />
            </button>
          </div>
          <ul className={styles.skippedList}>
            {skipped.map(item => <li key={item.employee_id}>{item.full_name} — {item.reason}</li>)}
          </ul>
        </div>
      )}

      {visibleRows.length === 0 ? (
        <div className={styles.state}>
          {rows.length === 0 ? 'В этом месяце уволенных нет' : 'Никого не найдено'}
        </div>
      ) : (
        <FiredTimesheetGrid
          rows={visibleRows}
          month={month}
          daysInMonth={daysInMonthOf(month)}
          selectedIds={selectedIds}
          isSelectable={isSelectable}
          onToggle={toggleRow}
          onOpenHistory={setHistoryRow}
        />
      )}

      {canSend && (
        <div className={styles.sendBar}>
          {sendHint && <span className={styles.sendHint}>{sendHint}</span>}
          <Button
            variant="primary"
            className={styles.sendButton}
            icon={<Send size={16} />}
            onClick={handleSend}
            disabled={!sendAllowed || sendableSelected.length === 0 || progress !== null}
          >
            Отправить в 1С ({sendableSelected.length})
          </Button>
        </div>
      )}

      {historyRow && (
        <FiredTimesheetHistoryModal
          month={month}
          employeeId={historyRow.employee_id}
          fullName={historyRow.full_name}
          onClose={() => setHistoryRow(null)}
        />
      )}
    </div>
  );
};
