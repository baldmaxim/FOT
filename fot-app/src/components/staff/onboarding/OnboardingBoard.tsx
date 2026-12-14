import { useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { ApiError } from '../../../api/client';
import { ClearableInput } from '../../ui/ClearableInput';
import {
  hiringOnboardingService,
  ONBOARDING_ACTIVE_STATUSES,
  ONBOARDING_CLOSED_STATUSES,
  type IOnboardingForm,
} from '../../../services/hiringOnboardingService';
import { createFioMatcher, includesText, withFioFallback } from '../../../utils/fioSearch';
import { formatDateRu, formatOnboardingAt, ONBOARDING_LIST_QK } from './onboardingFormat';
import { OnboardingFormPanel } from './OnboardingFormPanel';
import { OnboardingStatusBadge } from './OnboardingStatusBadge';
import ui from './onboarding.module.css';
import styles from './OnboardingBoard.module.css';

type BoardFilter = 'active' | 'completed' | 'closed' | 'all';

const FILTERS: ReadonlyArray<{ key: BoardFilter; label: string }> = [
  { key: 'active', label: 'Активные' },
  { key: 'completed', label: 'Оформлены' },
  { key: 'closed', label: 'Закрыты' },
  { key: 'all', label: 'Все' },
];

const matchesFilter = (form: IOnboardingForm, filter: BoardFilter): boolean => {
  if (filter === 'all') return true;
  if (filter === 'active') return ONBOARDING_ACTIVE_STATUSES.includes(form.status);
  if (filter === 'closed') return ONBOARDING_CLOSED_STATUSES.includes(form.status);
  return form.status === filter;
};

/** Действие за мной: заполнить, решить, отметить ответ кандидата, назначить оформление, оформить. */
const needsMyAction = (form: IOnboardingForm): boolean => (
  form.caps.can_submit || form.caps.can_hr_review || form.caps.can_decide || form.caps.can_answer_offer
  || form.caps.can_complete
  || (form.caps.can_schedule && form.status === 'offer_accepted')
);

/**
 * «Приём на работу»: бланки заявок на приём (миграции 399, 401) — вид во вкладке «Заявки на поиск сотрудников».
 * ?form=<id> открывает бланк сразу (из уведомлений, через OnboardingRedirect).
 */
export const OnboardingBoard: FC = () => {
  const [filter, setFilter] = useState<BoardFilter>('active');
  const [search, setSearch] = useState('');
  const [openId, setOpenId] = useState<number | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const urlFormId = Number(searchParams.get('form')) || null;
  const activeFormId = urlFormId ?? openId;

  const listQuery = useQuery({
    queryKey: ONBOARDING_LIST_QK,
    queryFn: () => hiringOnboardingService.list(),
    staleTime: 20_000,
    refetchOnMount: true,
    retry: false,
  });
  const forms = useMemo(() => listQuery.data?.data ?? [], [listQuery.data]);

  const counts = useMemo(() => {
    const result: Record<BoardFilter, number> = { active: 0, completed: 0, closed: 0, all: forms.length };
    for (const form of forms) {
      if (ONBOARDING_ACTIVE_STATUSES.includes(form.status)) result.active += 1;
      else if (form.status === 'completed') result.completed += 1;
      else if (ONBOARDING_CLOSED_STATUSES.includes(form.status)) result.closed += 1;
    }
    return result;
  }, [forms]);

  // ФИО — общим поиском (ё = е, раскладка, одна опечатка), должность — вхождением.
  const visible = useMemo(() => {
    const matcher = createFioMatcher(search);
    const inFilter = forms.filter(form => matchesFilter(form, filter));
    if (!matcher) return inFilter;
    return withFioFallback(matcher, mode => inFilter.filter(form => (
      matcher.matches(form.employee_full_name, mode) || includesText(form.position_title, search)
    )));
  }, [forms, filter, search]);

  const closePanel = () => {
    setOpenId(null);
    if (urlFormId != null) {
      setSearchParams(prev => {
        const next = new URLSearchParams(prev);
        next.delete('form');
        return next;
      }, { replace: true });
    }
  };

  const status = listQuery.error instanceof ApiError ? listQuery.error.status : null;

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        <div className={styles.chips} role="tablist" aria-label="Статус бланков">
          {FILTERS.map(item => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={filter === item.key}
              className={`${styles.chip} ${filter === item.key ? styles.chipActive : ''}`}
              onClick={() => setFilter(item.key)}
            >
              {item.label} <span className={styles.chipCount}>{counts[item.key]}</span>
            </button>
          ))}
        </div>
        <ClearableInput
          className={styles.search}
          value={search}
          onValueChange={setSearch}
          clearLabel="Очистить поиск"
          placeholder="Поиск по ФИО или должности"
          autoComplete="off"
          enterKeyHint="search"
        />
      </div>

      {listQuery.isLoading ? (
        <div className={ui.empty}>Загрузка…</div>
      ) : listQuery.isError ? (
        <div className={ui.empty}>
          {status === 404 ? 'Раздел «Приём на работу» выключен.' : status === 403 ? 'Нет доступа к бланкам приёма.' : 'Не удалось загрузить бланки.'}
        </div>
      ) : visible.length === 0 ? (
        <div className={ui.empty}>{forms.length === 0 ? 'Бланков пока нет.' : 'Нет бланков в этом фильтре.'}</div>
      ) : (
        <div className={styles.list}>
          <div className={styles.headRow} aria-hidden="true">
            <span>Сотрудник</span>
            <span>Отдел</span>
            <span>Выход</span>
            <span>Руководитель</span>
            <span>Оформление</span>
            <span>Статус</span>
          </div>
          {visible.map(form => (
            <button key={form.id} type="button" className={styles.row} onClick={() => setOpenId(form.id)}>
              <span className={styles.cellMain}>
                <span className={styles.name}>
                  {form.employee_full_name}
                  {needsMyAction(form) && <span className={styles.mine}>ваш ход</span>}
                </span>
                <span className={styles.position}>{form.position_title ?? '—'}</span>
              </span>
              <span className={styles.cell} data-caption="Отдел">{form.department_name ?? '—'}</span>
              <span className={styles.cell} data-caption="Выход">{formatDateRu(form.start_date)}</span>
              <span className={styles.cell} data-caption="Руководитель">{form.manager_name ?? '—'}</span>
              <span className={styles.cell} data-caption="Оформление">
                {form.onboarding_at ? formatOnboardingAt(form.onboarding_at) : '—'}
                {form.onboarding_at && form.responsible_name && <span className={styles.cellSub}>{form.responsible_name}</span>}
              </span>
              <span className={styles.cellStatus}><OnboardingStatusBadge status={form.status} /></span>
            </button>
          ))}
        </div>
      )}

      {activeFormId != null && (
        <OnboardingFormPanel key={activeFormId} formId={activeFormId} onClose={closePanel} />
      )}
    </div>
  );
};
