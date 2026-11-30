import { type FC, useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  useMtsSubscribers,
  useMtsSubscribersMeta,
  useMtsLastLocations,
  useMtsSkudPasses,
  useMtsMappings,
  useMtsSuggestions,
  useMtsConnectionSettings,
  getMtsSubscribersQueryKey,
  getMtsLocationsQueryKey,
  getMtsMappingsQueryKey,
  getMtsSkudPassesQueryKey,
} from '../../hooks/useMtsData';
import { mtsService, type IMtsSkudPass, type IMtsSubscriber } from '../../services/mtsService';
import { ApiError } from '../../api/client';
import { OsmCoord } from './OsmCoord';
import { EmployeeFioPicker } from './EmployeeFioPicker';
import { MtsRequestLocationModal } from './MtsRequestLocationModal';
import { MtsHistoryModal } from './MtsHistoryModal';
import { ZoneCheckBadge } from './ZoneCheckBadge';
import styles from './MtsPage.module.css';
import { createFioMatcher, withFioFallback } from '../../utils/fioSearch';
import { TableSortHeader } from '../../components/ui/TableSortHeader';
import { ColumnValuesFilterPopover } from '../../components/ui/ColumnValuesFilterPopover';
import {
  applyTableView,
  columnFilterOptions,
  isColumnFiltered,
  setColumnFilter,
  toggleSort,
  type ITableColumn,
  type ITableView,
} from '../../utils/tableView';
import {
  effectiveZoneCheck,
  isZoneCheckUnavailable,
  skudObjectLabel,
  skudPassTimeLabel,
  zoneFilterValue,
  zoneStatusOf,
} from '../../utils/mtsZoneCheck';

const errText = (e: unknown, fallback: string): string =>
  e instanceof ApiError ? e.message : fallback;

const mtsErrorDetails = (e: unknown): string | null => {
  if (!(e instanceof ApiError)) return null;
  const d = (e.details as
    | { mtsHttp?: number; mtsCode?: number | null; mtsDescription?: string | null; mtsMessage?: string; internal?: string }
    | undefined) ?? {};
  const parts: string[] = [`HTTP ${e.status}`];
  if (d.mtsHttp !== undefined && d.mtsHttp !== e.status) parts.push(`upstream=${d.mtsHttp}`);
  if (d.mtsCode != null) parts.push(`код МТС=${d.mtsCode}`);
  if (d.mtsDescription) parts.push(d.mtsDescription);
  if (d.mtsMessage && d.mtsMessage !== e.message) parts.push(d.mtsMessage);
  return parts.join(' · ');
};

const FRESH_LOC_MS = 15 * 60_000;

/** Столбец «Позиция»: фильтр по метке «дальше 1 км», сортировка по расстоянию до зоны объекта входа. */
const POSITION_KEY = 'position';
/** Столбец «Объект»: последний проход СКУД — фильтр и сортировка по названию объекта. */
const OBJECT_KEY = 'object';

export const SubscribersTab: FC = () => {
  const queryClient = useQueryClient();
  const connQuery = useMtsConnectionSettings();
  const configured = Boolean(connQuery.data?.hasToken);

  const subsQuery = useMtsSubscribers(configured);
  const subsMetaQuery = useMtsSubscribersMeta(configured);
  const locQuery = useMtsLastLocations(configured);
  const passesQuery = useMtsSkudPasses(configured);
  const mapQuery = useMtsMappings(configured);
  const suggQuery = useMtsSuggestions(configured);

  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [requestSubscriber, setRequestSubscriber] = useState<IMtsSubscriber | null>(null);
  const [historySubscriber, setHistorySubscriber] = useState<IMtsSubscriber | null>(null);
  const [view, setView] = useState<ITableView>({ sort: '', dir: 'asc', filters: {} });
  const [filterFor, setFilterFor] = useState<{ key: string; anchor: HTMLElement } | null>(null);

  const locById = useMemo(() => {
    const m = new Map<number, NonNullable<typeof locQuery.data>[number]>();
    for (const l of locQuery.data ?? []) m.set(l.subscriberID, l);
    return m;
  }, [locQuery.data]);

  const passBySub = useMemo(() => {
    const m = new Map<number, IMtsSkudPass>();
    for (const p of passesQuery.data ?? []) m.set(p.subscriberId, p);
    return m;
  }, [passesQuery.data]);

  const mapBySub = useMemo(() => {
    const m = new Map<number, NonNullable<typeof mapQuery.data>[number]>();
    for (const r of mapQuery.data ?? []) m.set(r.subscriberId, r);
    return m;
  }, [mapQuery.data]);

  const filtered = useMemo(() => {
    const all = subsQuery.data ?? [];
    const q = search.trim().toLowerCase();
    const matcher = createFioMatcher(search);
    if (!q || !matcher) return all;
    // Имя абонента — точно (ё = е, раскладка), без точных — с одной ошибкой; телефоны и ID — прежним вхождением.
    return withFioFallback(matcher, mode => all.filter(s => {
      const phoneFromMap = mapBySub.get(s.subscriberID)?.phone || '';
      return (
        matcher.matches(s.name, mode)
        || (s.phone || '').toLowerCase().includes(q)
        || phoneFromMap.toLowerCase().includes(q)
        || String(s.subscriberID).includes(q)
      );
    }));
  }, [subsQuery.data, search, mapBySub]);

  const zoneCheckUnavailable = isZoneCheckUnavailable(locQuery.data);

  // Цвет гаснет, если проход в «Объекте» новее входа, по которому считал сервер (запросы обновляются порознь).
  const checkOf = useCallback(
    (subscriberId: number) => effectiveZoneCheck(locById.get(subscriberId)?.zoneCheck, passBySub.get(subscriberId)),
    [locById, passBySub],
  );

  const tableColumns = useMemo<ITableColumn<IMtsSubscriber>[]>(() => [
    {
      key: POSITION_KEY,
      label: 'Позиция',
      type: 'text',
      text: s => zoneFilterValue(checkOf(s.subscriberID)),
      sortValue: (s) => {
        const check = checkOf(s.subscriberID);
        return zoneStatusOf(check) === 'none' ? null : check?.distanceM ?? null;
      },
    },
    {
      key: OBJECT_KEY,
      label: 'Объект',
      type: 'text',
      text: s => skudObjectLabel(passBySub.get(s.subscriberID)),
      sortValue: s => (passBySub.has(s.subscriberID) ? skudObjectLabel(passBySub.get(s.subscriberID)) : null),
    },
  ], [checkOf, passBySub]);

  const rows = useMemo(
    () => applyTableView(filtered, tableColumns, view),
    [filtered, tableColumns, view],
  );
  const filterColumn = filterFor ? tableColumns.find(c => c.key === filterFor.key) ?? null : null;

  const applyMapping = async (subscriberId: number, employeeId: number | null) => {
    setBusy(true);
    setStatus(null);
    try {
      const sub = (subsQuery.data ?? []).find(s => s.subscriberID === subscriberId);
      await mtsService.setMapping({
        subscriberId,
        employeeId,
        phone: sub?.phone ?? null,
        displayName: sub?.name ?? null,
      });
      await queryClient.invalidateQueries({ queryKey: getMtsMappingsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getMtsLocationsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getMtsSkudPassesQueryKey() });
      setStatus({ ok: true, msg: 'Привязка обновлена' });
    } catch (e) {
      setStatus({ ok: false, msg: errText(e, 'Ошибка привязки') });
    } finally {
      setBusy(false);
    }
  };

  const applyAllSuggestions = async () => {
    const list = suggQuery.data ?? [];
    if (list.length === 0) return;
    setBusy(true);
    setStatus(null);
    try {
      for (const s of list) {
        const sub = (subsQuery.data ?? []).find(x => x.subscriberID === s.subscriberId);
        await mtsService.setMapping({
          subscriberId: s.subscriberId,
          employeeId: s.employeeId,
          phone: sub?.phone ?? null,
          displayName: sub?.name ?? null,
        });
      }
      await queryClient.invalidateQueries({ queryKey: getMtsMappingsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getMtsLocationsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getMtsSkudPassesQueryKey() });
      setStatus({ ok: true, msg: `Применено привязок: ${list.length}` });
    } catch (e) {
      setStatus({ ok: false, msg: errText(e, 'Ошибка автоподбора') });
    } finally {
      setBusy(false);
    }
  };

  const refreshLocations = () => {
    queryClient.invalidateQueries({ queryKey: getMtsLocationsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getMtsSkudPassesQueryKey() });
  };

  return (
    <section className={styles.card}>
      <div className={styles.toolbarRow}>
        <input
          className={`${styles.input} ${styles.searchInput}`}
          type="search"
          placeholder="Поиск по ФИО, телефону, ID…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <div className={styles.actions}>
          <button
            className={styles.btnSecondary}
            onClick={() => {
              queryClient.invalidateQueries({ queryKey: getMtsSubscribersQueryKey() });
              queryClient.invalidateQueries({ queryKey: getMtsLocationsQueryKey() });
            }}
            disabled={busy}
          >
            Обновить
          </button>
          <button className={styles.btnSecondary} onClick={refreshLocations} disabled={busy}>
            Обновить геопозиции
          </button>
          <button
            className={styles.btnSecondary}
            onClick={applyAllSuggestions}
            disabled={busy || (suggQuery.data?.length ?? 0) === 0}
          >
            Автоподбор по ФИО ({suggQuery.data?.length ?? 0})
          </button>
        </div>
      </div>

      <p className={styles.hint}>
        Список номеров (SIM) корпоративного аккаунта МТС. Назначьте каждому абоненту сотрудника FOT
        (вручную табельный номер или «Автоподбор по ФИО»). После привязки сотрудник появится во
        вкладке «Сотрудники».
      </p>

      {subsMetaQuery.data?.meta && (
        <div className={styles.diagInline}>
          <span>В МТС всего: <b>{subsMetaQuery.data.meta.upstreamTotal ?? '—'}</b></span>
          <span>Вам видно: <b>{subsMetaQuery.data.data.length}</b></span>
          <span>Скрыто фильтром доступа: <b>{subsMetaQuery.data.meta.filteredOut ?? 0}</b></span>
          {subsMetaQuery.data.meta.mappingsWithEmployee != null && (
            <span>Привязок (всего/в скоупе): <b>{subsMetaQuery.data.meta.mappingsWithEmployee}/{subsMetaQuery.data.meta.mappingsInScope ?? 0}</b></span>
          )}
        </div>
      )}

      {status && <p className={status.ok ? styles.ok : styles.err}>{status.msg}</p>}

      {subsQuery.isError && (
        <p className={styles.err}>
          Не удалось загрузить абонентов
          {mtsErrorDetails(subsQuery.error) && <><br /><code>{mtsErrorDetails(subsQuery.error)}</code></>}
        </p>
      )}
      {subsQuery.isLoading && <p className={styles.hint}>Загрузка…</p>}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Абонент (МТС)</th>
              <th>Телефон</th>
              <th>Статус</th>
              <TableSortHeader
                sortKey={POSITION_KEY}
                label="Позиция"
                activeKey={view.sort}
                dir={view.dir}
                onSort={key => setView(v => toggleSort(v, key))}
                onOpenFilter={(key, anchor) => setFilterFor({ key, anchor })}
                filterActive={isColumnFiltered(view, POSITION_KEY)}
                title="Расстояние до зоны объекта, куда вошёл по СКУД: цвет — пока на объекте и в смену по графику"
              />
              <TableSortHeader
                sortKey={OBJECT_KEY}
                label="Объект"
                activeKey={view.sort}
                dir={view.dir}
                onSort={key => setView(v => toggleSort(v, key))}
                onOpenFilter={(key, anchor) => setFilterFor({ key, anchor })}
                filterActive={isColumnFiltered(view, OBJECT_KEY)}
                title="Последний проход СКУД со вчерашнего дня"
              />
              <th>Сотрудник FOT</th>
              <th>Привязка</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(s => {
              const loc = locById.get(s.subscriberID);
              const pass = passBySub.get(s.subscriberID);
              const lat = loc?.latitude ?? s.latitude;
              const lon = loc?.longitude ?? s.longitude;
              const row = mapBySub.get(s.subscriberID);
              const phoneDisplay = s.phone || row?.phone || '—';

              const locRecentMs = loc?.locationDate
                ? Date.now() - new Date(loc.locationDate).getTime()
                : null;
              const isFreshLoc = locRecentMs !== null && locRecentMs <= FRESH_LOC_MS;

              let statusLabel: string;
              let statusClass = styles.statusOffline ?? '';
              if (s.isOnline === true) {
                statusLabel = 'онлайн';
                statusClass = styles.statusOnline ?? '';
              } else if (s.isOnline === null || s.isOnline === undefined) {
                statusLabel = isFreshLoc ? 'свежая позиция' : 'неизв.';
                statusClass = isFreshLoc ? styles.statusOnline ?? '' : '';
              } else {
                statusLabel = isFreshLoc ? 'офлайн, свежая позиция' : 'офлайн';
              }

              return (
                <tr key={s.subscriberID}>
                  <td>{s.name || `#${s.subscriberID}`}</td>
                  <td>{phoneDisplay}</td>
                  <td className={statusClass}>{statusLabel}</td>
                  <td>
                    <div className={styles.positionCell}>
                      {lat != null && lon != null ? <OsmCoord lat={lat} lng={lon} /> : '—'}
                      <ZoneCheckBadge
                        check={checkOf(s.subscriberID)}
                        accuracy={loc?.accuracy ?? null}
                        unavailable={zoneCheckUnavailable && loc !== undefined}
                      />
                    </div>
                  </td>
                  <td>
                    <div className={styles.positionCell}>
                      <span>{skudObjectLabel(pass)}</span>
                      {pass && <span className={styles.objectMeta}>{skudPassTimeLabel(pass)}</span>}
                    </div>
                  </td>
                  <td>{row?.employeeFullName || '—'}</td>
                  <td>
                    <div className={styles.mapCell}>
                      {row?.employeeId == null ? (
                        <EmployeeFioPicker
                          disabled={busy}
                          onSelect={(id) => applyMapping(s.subscriberID, id)}
                        />
                      ) : (
                        <button
                          className={styles.btnSm}
                          disabled={busy}
                          onClick={() => applyMapping(s.subscriberID, null)}
                        >
                          Отвязать
                        </button>
                      )}
                      <button
                        className={styles.btnSm}
                        onClick={() => setHistorySubscriber(s)}
                        title="История перемещений (бесплатно, из БД)"
                      >
                        История
                      </button>
                      <button
                        className={styles.btnDangerSm}
                        onClick={() => setRequestSubscriber(s)}
                        title="Запросить актуальное положение у МТС (ПЛАТНО)"
                      >
                        📍 Запросить (платно)
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {subsQuery.isSuccess && rows.length === 0 && (
              <tr>
                <td colSpan={7} className={styles.hint}>
                  {(subsQuery.data?.length ?? 0) === 0
                    ? 'Список пуст. Проверьте подключение или права доступа.'
                    : 'Ничего не найдено по запросу.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {filterFor && filterColumn && (
        <ColumnValuesFilterPopover
          label={filterColumn.label}
          options={columnFilterOptions(filtered, tableColumns, view.filters, filterColumn.key)}
          selected={view.filters[filterColumn.key] ?? []}
          anchor={filterFor.anchor}
          onApply={values => setView(v => setColumnFilter(v, filterColumn.key, values))}
          onClose={() => setFilterFor(null)}
        />
      )}
      {requestSubscriber && (
        <MtsRequestLocationModal
          subscriber={requestSubscriber}
          onClose={() => setRequestSubscriber(null)}
          onConfirmed={() => {
            setStatus({ ok: true, msg: 'Запрос отправлен. Свежая позиция придёт через несколько секунд.' });
          }}
        />
      )}
      {historySubscriber && (
        <MtsHistoryModal subscriber={historySubscriber} onClose={() => setHistorySubscriber(null)} />
      )}
    </section>
  );
};
