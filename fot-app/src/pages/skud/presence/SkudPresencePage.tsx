import { useMemo, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { usePresenceByObjectQuery, presenceByObjectQueryKey } from '../../../hooks/useEmployeeDirectory';
import { usePresenceRealtime } from '../../../hooks/usePresenceRealtime';
import { UsersIcon, SearchIcon } from '../../../components/ui/Icons';
import { useAuth } from '../../../contexts/AuthContext';
import type {
  IPresenceByObjectResponse,
  IPresenceObjectBucket,
  IPresenceObjectCompany,
  IPresenceObjectEmployee,
} from '../../../types';
import { ObjectCard } from './ObjectCard';
import { ObjectDetailsModal } from './ObjectDetailsModal';
import { ObjectDetailView } from './ObjectDetailView';
import { EntityFilter } from './EntityFilter';
import { PresenceExportModal } from './PresenceExportModal';
import { PresenceCustomerOrgsModal } from './PresenceCustomerOrgsModal';
import { isSyncedCompanyId } from './companyId.utils';
import styles from './SkudPresencePage.module.css';
import { createFioMatcher, includesText, type FioSearchMode, type IFioMatcher } from '../../../utils/fioSearch';

/** ФИО — проверкой ФИО (ё = е, раскладка, опечатка — в режиме fuzzy); должность и отдел — вхождением текста. */
const matchesEmployee = (
  emp: IPresenceObjectEmployee,
  search: string,
  matcher: IFioMatcher | null,
  mode: FioSearchMode,
): boolean => {
  if (!matcher) return true;
  return matcher.matches(emp.full_name, mode)
    || includesText(emp.position_name, search)
    || includesText(emp.department_name, search);
};

interface IFilteredBucket extends Omit<IPresenceObjectBucket, 'companies'> {
  companies: IPresenceObjectCompany[];
}

const filterData = (
  data: IPresenceByObjectResponse | undefined,
  search: string,
  selectedCompanyIds: Set<string>,
  selectedObjectIds: Set<string>,
  hideEmpty: boolean,
): {
  buckets: IFilteredBucket[];
  totalOnline: number;
  filteredCount: number;
} => {
  if (!data) return { buckets: [], totalOnline: 0, filteredCount: 0 };
  const q = search.toLowerCase();
  const hasCompanyFilter = selectedCompanyIds.size > 0;
  const hasObjectFilter = selectedObjectIds.size > 0;
  const isActive = q !== '' || hasCompanyFilter || hasObjectFilter;
  const matcher = createFioMatcher(search);

  // Точных (по ФИО, должности, отделу, компании, объекту) после фильтров нет — ФИО с одной ошибкой.
  const run = (mode: FioSearchMode) => {
    const buckets: IFilteredBucket[] = [];
    let filteredCount = 0;

    for (const bucket of data.buckets) {
      const objectKey = bucket.object_id ?? '__no_object__';
      if (hasObjectFilter && !selectedObjectIds.has(objectKey)) continue;

      // Поиск по названию объекта: совпал — показываем весь объект.
      const objectMatches = matcher !== null && includesText(bucket.object_name, search);

      const filteredCompanies: IPresenceObjectCompany[] = [];
      let bucketTotal = 0;

      for (const company of bucket.companies) {
        if (hasCompanyFilter && !selectedCompanyIds.has(company.company_id)) continue;
        // Поиск по названию компании: совпал — показываем весь её состав.
        const companyMatches = matcher !== null && includesText(company.company_name, search);
        const matched = objectMatches || companyMatches
          ? company.employees
          : company.employees.filter(emp => matchesEmployee(emp, search, matcher, mode));
        if (matched.length === 0 && isActive) continue;
        filteredCompanies.push({ ...company, online_count: matched.length, employees: matched });
        bucketTotal += matched.length;
        filteredCount += matched.length;
      }

      // Под активным поиском/фильтром объект без совпадений скрываем целиком.
      if (bucketTotal === 0 && (isActive || hideEmpty)) continue;

      buckets.push({ ...bucket, companies: filteredCompanies, online_count: bucketTotal });
    }

    return { buckets, totalOnline: data.total_online, filteredCount };
  };

  const exact = run('exact');
  if (exact.filteredCount > 0 || !matcher?.hasFuzzy) return exact;
  return run('fuzzy');
};

const bucketKey = (bucket: { object_id: string | null }): string => bucket.object_id ?? '__no_object__';

export const SkudPresencePage: FC = () => {
  // «Организации заказчиков» отмечает тот, у кого правка отдельного права в «Ролях» (сервер проверяет то же).
  // Эпоха доступа (миграция 409): смена объектов — новый ключ запроса и закрытое окно объекта.
  const { canEditPage, presenceAccessEpoch } = useAuth();
  const { data, isLoading, isError, refetch, isFetching } = usePresenceByObjectQuery({ accessEpoch: presenceAccessEpoch });
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [selectedCompanies, setSelectedCompanies] = useState<Set<string>>(new Set());
  const [selectedObjects, setSelectedObjects] = useState<Set<string>>(new Set());
  const [hideEmpty, setHideEmpty] = useState(false);
  // Окно объекта хранит ключ объекта и эпоху доступа, бакет берётся из свежих данных: объект пропал из ответа или
  // доступ сменился — окно закрыто.
  const [details, setDetails] = useState<{ key: string; epoch: number } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [customerOrgsOpen, setCustomerOrgsOpen] = useState(false);
  const canEditCustomerOrgs = canEditPage('/skud-presence/customer-orgs');

  // Прямой эфир: socket `presence_updated` (как на дашборде) → мгновенный
  // refetch. 30-сек polling в usePresenceByObjectQuery остаётся как fallback.
  usePresenceRealtime({
    owner: 'skud-presence',
    enabled: true,
    onPresenceUpdate: () => {
      void queryClient.invalidateQueries({ queryKey: presenceByObjectQueryKey() });
    },
  });

  const allCompanies = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, { id: string; name: string }>();
    for (const bucket of data.buckets) {
      for (const company of bucket.companies) {
        if (!map.has(company.company_id)) {
          map.set(company.company_id, { id: company.company_id, name: company.company_name });
        }
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }, [data]);

  const allObjects = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, { id: string; name: string }>();
    for (const bucket of data.buckets) {
      const id = bucket.object_id ?? '__no_object__';
      if (!map.has(id)) map.set(id, { id, name: bucket.object_name });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }, [data]);

  const filtered = useMemo(
    () => filterData(data, search.trim(), selectedCompanies, selectedObjects, hideEmpty),
    [data, search, selectedCompanies, selectedObjects, hideEmpty],
  );

  const toggleCompanyFilter = (id: string) => {
    setSelectedCompanies(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleObjectFilter = (id: string) => {
    setSelectedObjects(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const isFiltering = search.trim() !== ''
    || selectedCompanies.size > 0
    || selectedObjects.size > 0;
  const displayedTotal = isFiltering ? filtered.filteredCount : filtered.totalOnline;

  // Объект есть в свежем ответе — окно открыто (с учётом фильтров, а если они его скрыли — целиком); нет — закрыто.
  const detailsBucket = details && details.epoch === presenceAccessEpoch
    ? filtered.buckets.find(bucket => bucketKey(bucket) === details.key)
      ?? data?.buckets.find(bucket => bucketKey(bucket) === details.key)
      ?? null
    : null;
  const openDetails = (bucket: { object_id: string | null }) => setDetails({ key: bucketKey(bucket), epoch: presenceAccessEpoch });

  // Detail-view: ровно 1 приписанный объект (бэк отдаст ровно 1 bucket).
  // Только для чистого объектного режима: при object_employee (union — назначенный
  // объект + свои сотрудники на других) рисуем сетку, иначе чужие объекты скроются.
  const isSingleObjectView = !!data
    && data.scope_mode === 'object'
    && data.assigned_object_ids.length === 1;

  return (
    <div className={styles.page}>
      <div className={styles.toolbar}>
        <div className={styles.summary}>
          <UsersIcon className={styles.summaryIcon} />
          <div>
            <div className={styles.summaryValue}>{displayedTotal}</div>
            <div className={styles.summaryLabel}>
              {isFiltering ? `найдено из ${filtered.totalOnline}` : 'сейчас на объектах'}
            </div>
          </div>
        </div>

        <div className={styles.searchBox}>
          <SearchIcon className={styles.searchIcon} />
          <input
            className={styles.searchInput}
            type="search"
            placeholder="Поиск по ФИО, компании или объекту"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        <label className={styles.hideEmpty}>
          <input
            type="checkbox"
            checked={hideEmpty}
            onChange={e => setHideEmpty(e.target.checked)}
          />
          Скрыть пустые объекты
        </label>

        <button
          type="button"
          className={styles.refreshBtn}
          onClick={() => refetch()}
          disabled={isFetching}
          title="Обновить"
        >
          {isFetching ? 'Обновление…' : 'Обновить'}
        </button>
      </div>

      {/* Строка фильтров рендерится всегда — кнопка выгрузки не зависит от состава данных. */}
      <div className={styles.filters}>
        {allCompanies.length > 0 && (
          <EntityFilter
            label="Фильтр по компаниям"
            searchPlaceholder="Поиск компании"
            emptyText="Компании не найдены"
            allEntities={allCompanies}
            selected={selectedCompanies}
            onToggle={toggleCompanyFilter}
            onClear={() => setSelectedCompanies(new Set())}
            isSynced={isSyncedCompanyId}
          />
        )}
        {allObjects.length > 1 && !isSingleObjectView && (
          <EntityFilter
            label="Фильтр по объектам"
            searchPlaceholder="Поиск объекта"
            emptyText="Объекты не найдены"
            allEntities={allObjects}
            selected={selectedObjects}
            onToggle={toggleObjectFilter}
            onClear={() => setSelectedObjects(new Set())}
          />
        )}
        {canEditCustomerOrgs && (
          <button
            type="button"
            className={styles.customerOrgsBtn}
            onClick={() => setCustomerOrgsOpen(true)}
          >
            Организации заказчиков
          </button>
        )}
        <button
          type="button"
          className={styles.exportBtn}
          onClick={() => setExportOpen(true)}
        >
          Экспорт в Excel
        </button>
      </div>

      {isLoading && <div className={styles.state}>Загрузка…</div>}
      {isError && (
        <div className={`${styles.state} ${styles.stateError}`}>
          Не удалось загрузить данные. Попробуйте обновить страницу.
        </div>
      )}

      {!isLoading && !isError && filtered.buckets.length === 0 && (
        <div className={styles.state}>
          {data?.scope_mode === 'employee'
            ? 'Сейчас никого из ваших сотрудников на объектах нет'
            : data && !data.is_unrestricted && data.assigned_object_ids.length === 0
              ? 'У вас нет привязанных объектов. Обратитесь к администратору.'
              : (data?.total_online ?? 0) === 0
                ? 'Сейчас на объектах никого нет'
                : 'Под выбранные фильтры никто не подходит'}
        </div>
      )}

      {isSingleObjectView && filtered.buckets[0] ? (
        // Один объект — в колонке той же сетки: шириной карточки, а не на всю страницу; люди раскрываются внутри.
        <div className={styles.grid}>
          <ObjectDetailView bucket={filtered.buckets[0]} className={styles.singleObjectView} />
        </div>
      ) : (
        <div className={styles.grid}>
          {filtered.buckets.map(bucket => (
            <ObjectCard
              key={bucketKey(bucket)}
              bucket={bucket}
              onOpenDetails={openDetails}
            />
          ))}
        </div>
      )}

      {detailsBucket && (
        <ObjectDetailsModal
          bucket={detailsBucket}
          onClose={() => setDetails(null)}
        />
      )}

      {exportOpen && <PresenceExportModal onClose={() => setExportOpen(false)} />}
      {customerOrgsOpen && <PresenceCustomerOrgsModal onClose={() => setCustomerOrgsOpen(false)} />}
    </div>
  );
};
