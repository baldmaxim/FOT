import { lazy, Suspense, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Plus, Users2 } from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import { hiringRequestService, stageMeta, type HiringStage } from '../../../services/hiringRequestService';
import { HIRING_ONBOARDING_PAGE } from '../../../utils/pageAccess';
import { HiringRequestCreateModal } from './HiringRequestCreateModal';
import { HiringRequestPanel } from './HiringRequestPanel';
import { RecruiterPoolModal } from './RecruiterPoolModal';
import { HiringAnalytics } from './HiringAnalytics';
import { HiringDepartmentGroups } from './HiringDepartmentGroups';
import styles from './hiring.module.css';

const OnboardingBoard = lazy(() => import('../onboarding/OnboardingBoard').then(m => ({ default: m.OnboardingBoard })));

export const HIRING_QK = ['hiring-requests'];

const HIRING_PAGE = '/staff-control/hiring';

type HiringView = 'board' | 'analytics' | 'onboarding';

/** Состояние перехода: открыть вид «Приём на работу» (ссылка из уведомления, см. OnboardingRedirect). */
export interface IHiringNavState {
  hiringView?: 'onboarding';
}

const isArchived = (stage: HiringStage): boolean => stage === 'closed' || stage === 'cancelled';

interface IHiringRequestsBoardProps {
  /** Добавляет внешние отступы — для standalone-использования в ЛК (EmployeeLayout не пэддит контент). */
  padded?: boolean;
}

/**
 * «Заявки на поиск сотрудников» и бланки заявок на приём (миграции 399, 401) — третьим видом «Приём на работу».
 * Ключ бланков без ключа заявок (ИТ, кадровик-оформитель, руководитель бланка) — только бланки, заявки не грузятся.
 */
export const HiringRequestsBoard: FC<IHiringRequestsBoardProps> = ({ padded = false }) => {
  const { canViewPage } = useAuth();
  const canHiring = canViewPage(HIRING_PAGE);
  const canOnboarding = canViewPage(HIRING_ONBOARDING_PAGE);
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // Переход из уведомления: вид в состоянии перехода, бланк — ?form=.
  const navWantsOnboarding = canOnboarding && (
    (location.state as IHiringNavState | null)?.hiringView === 'onboarding' || searchParams.has('form')
  );

  const [stageFilter, setStageFilter] = useState<HiringStage | 'all' | 'archive'>('all');
  const [view, setView] = useState<HiringView>(() => (navWantsOnboarding ? 'onboarding' : 'board'));
  const [createOpen, setCreateOpen] = useState(false);
  const [poolOpen, setPoolOpen] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);

  // Новый переход к бланку, когда доска уже открыта, — переключить вид (подстройка при смене location.key).
  const [seenNavKey, setSeenNavKey] = useState(location.key);
  if (location.key !== seenNavKey) {
    setSeenNavKey(location.key);
    if (navWantsOnboarding) setView('onboarding');
  }

  const { data, isLoading } = useQuery({
    queryKey: HIRING_QK,
    queryFn: () => hiringRequestService.list(),
    staleTime: 20_000,
    enabled: canHiring,
  });
  const requests = data?.data ?? [];
  const caps = data?.meta ?? { can_manage: false, is_recruiter: false, can_create: false, applicant_departments: [] };
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const r of requests) c[r.stage] = (c[r.stage] ?? 0) + 1;
    return c;
  }, [requests]);

  const wrapClass = `${styles.wrap}${padded ? ' ' + styles.padded : ''}`;

  /** Уйти с бланков: открытый из уведомления ?form= не должен вернуть вид при следующем переходе. */
  const selectView = (next: HiringView): void => {
    setView(next);
    if (next !== 'onboarding' && searchParams.has('form')) {
      setSearchParams(prev => {
        const params = new URLSearchParams(prev);
        params.delete('form');
        return params;
      }, { replace: true });
    }
  };

  const onboardingBoard = (
    <Suspense fallback={<div className={styles.empty}>Загрузка…</div>}>
      <OnboardingBoard />
    </Suspense>
  );

  if (!canHiring) {
    return <div className={wrapClass}>{onboardingBoard}</div>;
  }

  const showSwitch = caps.can_manage || canOnboarding;
  const viewSwitch = showSwitch && (
    <div className={styles.viewSwitch}>
      <button type="button" className={view === 'board' ? styles.on : undefined} onClick={() => selectView('board')}>Доска</button>
      {caps.can_manage && (
        <button type="button" className={view === 'analytics' ? styles.on : undefined} onClick={() => selectView('analytics')}>Аналитика</button>
      )}
      {canOnboarding && (
        <button type="button" className={view === 'onboarding' ? styles.on : undefined} onClick={() => selectView('onboarding')}>
          Приём на работу
        </button>
      )}
    </div>
  );

  const open = requests.filter(r => r.stage !== 'closed' && r.stage !== 'rework' && r.stage !== 'cancelled' && r.stage !== 'paused').length;
  const closed = requests.filter(r => r.stage === 'closed').length;
  const rework = requests.filter(r => r.stage === 'rework').length;
  const paused = requests.filter(r => r.stage === 'paused').length;
  const avgDays = closed > 0
    ? Math.round(requests.filter(r => r.stage === 'closed').reduce((a, r) => a + r.days_in_work, 0) / closed)
    : null;

  // Закрытые и отменённые видны только в «Архиве».
  const archivedCount = requests.filter(r => isArchived(r.stage)).length;
  const activeCount = requests.length - archivedCount;
  const cards = requests.filter(r => {
    if (stageFilter === 'archive') return isArchived(r.stage);
    if (isArchived(r.stage)) return false;
    return stageFilter === 'all' || r.stage === stageFilter;
  });

  if (view === 'analytics') {
    return (
      <div className={wrapClass}>
        <div className={styles.toolbar}>{viewSwitch}</div>
        <HiringAnalytics />
      </div>
    );
  }

  if (view === 'onboarding' && canOnboarding) {
    return (
      <div className={wrapClass}>
        <div className={styles.toolbar}>{viewSwitch}</div>
        {onboardingBoard}
      </div>
    );
  }

  return (
    <div className={wrapClass}>
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          {viewSwitch}
          {caps.can_manage && (
            <button className={styles.btnGhost} onClick={() => setPoolOpen(true)}>
              <Users2 size={14} /> Команда подбора
            </button>
          )}
        </div>
        {caps.can_create && (
          <button className={styles.btnCreate} onClick={() => setCreateOpen(true)}>
            <Plus size={16} /> Создать заявку на поиск сотрудника
          </button>
        )}
      </div>

      <div className={styles.strip}>
        <span className={styles.it}><b>{requests.length}</b> {caps.can_manage ? 'всего' : 'заявок'}</span>
        <span className={styles.sep}>·</span>
        <span className={styles.it}><b>{open}</b> открыто</span>
        <span className={styles.sep}>·</span>
        <span className={styles.it}><b>{closed}</b> закрыто</span>
        <span className={styles.sep}>·</span>
        <span className={styles.it}>средний срок <b>{avgDays == null ? '—' : `${avgDays} дн`}</b></span>
        {paused > 0 && <>
          <span className={styles.sep}>·</span>
          <span className={styles.it}><b>{paused}</b> на паузе</span>
        </>}
        {rework > 0 && <>
          <span className={styles.sep}>·</span>
          <span className={styles.it} style={{ color: 'var(--error)' }}><b>{rework}</b> на доработке</span>
        </>}
      </div>

      <div className={styles.stages}>
        <button className={`${styles.scount} ${stageFilter === 'all' ? styles.on : ''}`} onClick={() => setStageFilter('all')}>
          <span className={styles.d} style={{ background: 'var(--text-secondary)' }} />Все <span className={styles.n}>{activeCount}</span>
        </button>
        {(['new', 'in_progress', 'interview', 'offer', 'paused', 'rework'] as HiringStage[]).map(s => {
          if (!counts[s]) return null;
          const m = stageMeta(s);
          return (
            <button key={s} className={`${styles.scount} ${stageFilter === s ? styles.on : ''}`} style={{ color: m.color }} onClick={() => setStageFilter(s)}>
              <span className={styles.d} style={{ background: m.color }} />{m.label} <span className={styles.n}>{counts[s]}</span>
            </button>
          );
        })}
        {archivedCount > 0 && (
          <button className={`${styles.scount} ${stageFilter === 'archive' ? styles.on : ''}`} style={{ color: 'var(--success)' }} onClick={() => setStageFilter('archive')}>
            <span className={styles.d} style={{ background: 'var(--success)' }} />Архив <span className={styles.n}>{archivedCount}</span>
          </button>
        )}
      </div>

      {isLoading ? (
        <div className={styles.empty}>Загрузка…</div>
      ) : cards.length === 0 ? (
        <div className={styles.empty}>Нет заявок в этом фильтре.</div>
      ) : (
        <HiringDepartmentGroups requests={cards} onOpen={setOpenId} />
      )}

      <div className={styles.legend}>
        Клик по строке — рабочая панель: воронка кандидатов, ссылки HH, файлы, комментарии, переключатель этапа.
      </div>

      {createOpen && (
        <HiringRequestCreateModal
          onClose={() => setCreateOpen(false)}
          applicantDepartments={caps.applicant_departments ?? []}
        />
      )}
      {poolOpen && <RecruiterPoolModal onClose={() => setPoolOpen(false)} />}
      {openId != null && (
        <HiringRequestPanel
          requestId={openId}
          canManage={caps.can_manage}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
};
