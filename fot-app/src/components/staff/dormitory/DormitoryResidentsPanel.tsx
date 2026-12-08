import { useId, useMemo, useState, type FC } from 'react';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useSessionState } from '../../../hooks/useSessionState';
import {
  DORMITORY_RESIDENTS_KEY,
  dormitoryService,
  type IDormitoryResident,
} from '../../../services/dormitoryService';
import { formatDate } from '../../../utils/formatMoney';
import { housingPeriodLabel, mergeMonthResidents } from '../../../utils/housingMonths';
import {
  archiveMoveNote,
  buildDormitoryArchiveExport,
  buildDormitoryResidentsExport,
  closedInAnyMonth,
  dismissedTone,
  DORMITORY_ARCHIVE_COLUMNS,
  dormitoryResidentColumns,
  isDismissedStay,
  touchesAnyMonth,
} from '../../../utils/housingTables';
import { parseOneOf, parseString } from '../../../utils/sessionState';
import type { ITableView } from '../../../utils/tableView';
import { RegistryPanel } from '../../ui/registry/RegistryPanel';
import { DormitoriesModal } from './DormitoriesModal';
import { DormitoryPenaltiesPanel } from './DormitoryPenaltiesPanel';
import { DormitoryStayModal } from './DormitoryStayModal';
import styles from './DormitoryTab.module.css';
import { StayMoveModal } from './StayMoveModal';
import { useEmployeeCardCell } from './useEmployeeCardCell';
import { useHousingMonthQueries } from './useHousingMonthQueries';

interface IDormitoryResidentsPanelProps {
  canEdit: boolean;
  addresses: readonly string[];
  /** Выбранные месяцы (YYYY-MM): в таблице — жившие хоть день в любом из них. */
  months: string[];
  /** Возврат из карточки сотрудника — сюда (вкладка и месяцы). */
  cardBackPath: string;
  onChanged: () => void;
}

type Editor =
  | { mode: 'add' }
  // archived — открыта из «Архива»: без «Переселить» (уже выехал), после сохранения — куда ушла строка.
  | { mode: 'edit'; stay: IDormitoryResident; archived: boolean }
  | { mode: 'move'; stay: IDormitoryResident }
  | null;

/** Режим вкладки: жившие в месяце, «Архив» (выехавшие в месяце), «История взысканий». */
type ResidentsMode = 'current' | 'archive' | 'penalties';
const parseMode = parseOneOf<ResidentsMode>(['current', 'archive', 'penalties']);

/** «Все общежития» в селекте. */
const ALL = '';
const residentKey = (resident: IDormitoryResident): number => resident.id;
const residentName = (resident: IDormitoryResident): string => resident.full_name;
const BY_CHECK_OUT: ITableView = { sort: 'check_out', dir: 'desc', filters: {} };

const sameAddress = (a: string | null, b: string): boolean => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Вкладка «Общежитие» (миграция 371) — как отчёт 1С «Проживающие в общежитии последний вход (СКД)»: за выбранные
 * месяцы — все, кто жил хоть день в любом из них (сведения записи — за самый поздний такой месяц, mergeMonthResidents);
 * селект общежития (с числом живших в выбранных месяцах; «Все общежития» — плюс столбец
 * «Общежитие»), поиск по ФИО — по всем; №, Подразделение организации, Сотрудник (ссылка на карточку), Дата въезда,
 * Дата выезда, Паспорт (полный — с правкой «Реквизитов» или «Проживания»), Крайний проход (до конца месяца), Крайний проход на объекте,
 * Начальник участка, Комментарий; ширина столбцов — как в Excel. «Архив» (24.11.2026, было «История» — все
 * закончившиеся) — выехавшие в выбранных месяцах, с комментарием; с правом правки (08.12.2026) — клик по строке и ✎
 * (даты, общежитие, комментарий; без «Переселить»), 🗑; запись ушла из архива — тост, где она теперь.
 * «История взысканий» (миграция 378) — отдельный список
 * и «Чёрный список» пропусков. «Справочник» — справочник общежитий (миграция 377): при заселении и переселении
 * общежитие выбирают из него. С правом правки — «Заселить» (с комментарием и предупреждением о взысканиях), клик по
 * строке и ✎ (даты, выезд, комментарий, «Переселить в другое общежитие…»), 🗑 — ошибочная запись. Уволенные подсвечены, галочка
 * «Уволенные» в фильтре «Сотрудника» их скрывает, «Только уволенные» (08.12.2026) оставляет только их. Режим, общежитие,
 * поиск и фильтры переживают уход в карточку.
 */
export const DormitoryResidentsPanel: FC<IDormitoryResidentsPanelProps> = ({
  canEdit, addresses, months, cardBackPath, onChanged,
}) => {
  const toast = useToast();
  const selectId = useId();
  const [savedPlace, setPlace] = useSessionState<string>('housing.dormitory.place', ALL, { parse: parseString });
  const [mode, setMode] = useSessionState<ResidentsMode>('housing.dormitory.mode', 'current', { parse: parseMode });
  const archive = mode === 'archive';
  const monthLabel = housingPeriodLabel(months);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [editor, setEditor] = useState<Editor>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  // Прежний запрос за каждый месяц (кэш помесячный), месяцы — по одному.
  const query = useHousingMonthQueries(DORMITORY_RESIDENTS_KEY, months, dormitoryService.listResidents);
  const data = useMemo(() => (query.results ? mergeMonthResidents(query.results) : undefined), [query.results]);
  const cardCell = useEmployeeCardCell<IDormitoryResident>(cardBackPath);
  const today = data?.today ?? '';
  const all = useMemo(() => data?.residents ?? [], [data]);

  /** Жили хоть день в любом из выбранных месяцев. */
  const current = useMemo(() => all.filter(resident => touchesAnyMonth(resident, months)), [all, months]);
  /** «Архив»: выехавшие в выбранных месяцах (не позже сегодня). */
  const archived = useMemo(() => all.filter(resident => closedInAnyMonth(resident, months, today)), [all, months, today]);

  /**
   * Общежития с числом живших в выбранных месяцах — по написанию первой записи, без учёта регистра. Каждая запись —
   * один раз: закончившаяся в выбранном месяце есть и в нём, и в «Архиве».
   */
  const places = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const resident of all) {
      const label = (resident.address ?? '').trim();
      if (!label) continue;
      const key = label.toLowerCase();
      const entry = counts.get(key) ?? { label, count: 0 };
      if (touchesAnyMonth(resident, months)) entry.count += 1;
      counts.set(key, entry);
    }
    return [...counts.values()].sort((a, b) => a.label.localeCompare(b.label, 'ru'));
  }, [all, months]);

  // Сохранённое общежитие, которого больше нет в списке (переименовали, нет записей в охвате), — «Все общежития».
  const place = savedPlace === ALL || !data || places.some(item => item.label === savedPlace) ? savedPlace : ALL;
  const source = archive ? archived : current;
  const rows = useMemo(
    () => (data ? (place === ALL ? source : source.filter(resident => sameAddress(resident.address, place))) : undefined),
    [data, place, source],
  );
  const withPlace = place === ALL;
  const title = place === ALL ? 'Общежития' : place;
  const columns = useMemo(() => (archive ? DORMITORY_ARCHIVE_COLUMNS : dormitoryResidentColumns(withPlace)), [archive, withPlace]);
  const toggleMode = (next: ResidentsMode) => setMode(prev => (prev === next ? 'current' : next));
  const openEditor = (resident: IDormitoryResident) => setEditor({ mode: 'edit', stay: resident, archived: archive });

  const remove = async (resident: IDormitoryResident) => {
    if (busyId !== null) return;
    if (!window.confirm(`Удалить запись: ${resident.full_name}, въезд ${formatDate(resident.check_in)}? Выезд ставят в ✎.`)) return;
    setBusyId(resident.id);
    try {
      await dormitoryService.remove(resident.id);
      onChanged();
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось удалить');
    } finally {
      setBusyId(null);
    }
  };

  const aside = () => (
    <div className={styles.aside}>
      {mode !== 'penalties' && (
        <select
          id={selectId}
          className={styles.select}
          value={place}
          onChange={event => setPlace(event.target.value)}
          aria-label="Общежитие"
        >
          <option value={ALL}>{`Все общежития (${current.length})`}</option>
          {places.map(item => (
            <option key={item.label} value={item.label}>{`${item.label} (${item.count})`}</option>
          ))}
        </select>
      )}
      <button type="button" className={styles.toggle} aria-pressed={archive} onClick={() => toggleMode('archive')}>
        Архив
      </button>
      <button
        type="button"
        className={styles.toggle}
        aria-pressed={mode === 'penalties'}
        onClick={() => toggleMode('penalties')}
      >
        История взысканий
      </button>
      <button type="button" className={styles.toggle} onClick={() => setDirectoryOpen(true)}>
        Справочник
      </button>
    </div>
  );

  return (
    <>
      {mode === 'penalties' ? (
        <DormitoryPenaltiesPanel canEdit={canEdit} cardBackPath={cardBackPath} searchAside={aside} />
      ) : (
        <RegistryPanel
          // Другие столбцы — заново; сортировка, фильтры и поиск — из sessionStorage (viewKey), не сбрасываются.
          key={archive ? 'archive' : `current-${withPlace ? 'all' : 'one'}`}
          columnWidthsKey={archive ? 'housing.dormitory-history' : 'housing.dormitory'}
          viewKey={archive ? 'housing.dormitory.archive' : 'housing.dormitory'}
          emptyFilterFirst
          isDismissed={isDismissedStay}
          cellRenderers={cardCell}
          label={archive ? `${title} — архив, ${monthLabel}` : title}
          columns={columns}
          rows={rows}
          isLoading={query.isLoading}
          isError={query.isError}
          onRetry={query.retry}
          rowKey={residentKey}
          rowLabel={residentName}
          searchText={residentName}
          fioSearch
          {...(archive ? { initialView: BY_CHECK_OUT } : {})}
          searchAside={aside}
          buildExport={archive ? buildDormitoryArchiveExport(title, monthLabel) : buildDormitoryResidentsExport(title, withPlace)}
          sendExport={dormitoryService.exportTable}
          onAdd={canEdit && !archive ? () => setEditor({ mode: 'add' }) : undefined}
          addLabel="Заселить"
          // ✎, клик по строке и 🗑 — и в «Архиве» (08.12.2026); «Заселить» — только в списке месяца.
          onEdit={canEdit ? openEditor : undefined}
          // Клик по строке — то же окно, что ✎ (26.11.2026, как «Компенсация аренды»).
          onRowClick={canEdit ? openEditor : undefined}
          onDelete={canEdit ? resident => { void remove(resident); } : undefined}
          busyKey={busyId}
          rowTone={resident => dismissedTone(resident, today)}
        />
      )}

      {editor?.mode === 'add' && (
        <DormitoryStayModal
          addresses={addresses}
          {...(place === ALL ? {} : { initialAddress: place })}
          fixedKind="dormitory"
          withComment
          penaltyCheck
          onClose={() => setEditor(null)}
          onSaved={onChanged}
        />
      )}
      {editor?.mode === 'edit' && (
        <DormitoryStayModal
          stay={editor.stay}
          addresses={addresses}
          withComment
          // Из «Архива» — без «Переселить»: сотрудник уже выехал.
          {...(editor.archived ? {} : {
            onMove: () => setEditor({ mode: 'move', stay: editor.stay }),
            moveLabel: 'Переселить в другое общежитие…',
          })}
          onClose={() => setEditor(prev => (prev?.mode === 'edit' ? null : prev))}
          onSaved={saved => {
            onChanged();
            const note = editor.archived ? archiveMoveNote(saved, months, today) : null;
            if (note) toast.info(note);
          }}
        />
      )}
      {editor?.mode === 'move' && (
        <StayMoveModal
          stay={editor.stay}
          addresses={addresses}
          apartments={[]}
          allowFlat={false}
          today={today}
          onClose={() => setEditor(null)}
          onSaved={onChanged}
        />
      )}
      {directoryOpen && (
        <DormitoriesModal canEdit={canEdit} onClose={() => setDirectoryOpen(false)} onChanged={onChanged} />
      )}
    </>
  );
};
