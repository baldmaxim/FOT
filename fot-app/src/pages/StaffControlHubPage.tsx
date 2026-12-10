import { lazy, useMemo, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Users, Briefcase, CalendarOff, ClipboardCheck, UserPlus, BedDouble, CircleMinus } from 'lucide-react';
import { HubShell, type IHubTab } from '../components/hub/HubShell';
import { useAuth } from '../contexts/AuthContext';
import { hrProfileService } from '../services/hrProfileService';
import { HIRING_ONBOARDING_PAGE } from '../utils/pageAccess';
// Панель фильтров общая для вкладок раздела. Импорт здесь, а не в ленивых вкладках:
// хаб грузится раньше любой из них, поэтому стили на месте при любом порядке открытия.
import '../styles/FilterBar.css';

const StaffControlPage = lazy(() => import('./StaffControlPage').then(m => ({ default: m.StaffControlPage })));
const HiringRequestsBoard = lazy(() => import('../components/staff/hiring/HiringRequestsBoard').then(m => ({ default: m.HiringRequestsBoard })));
const WeekendsTab = lazy(() => import('../components/staff/weekends/WeekendsTab').then(m => ({ default: m.WeekendsTab })));
const CorrectionsTab = lazy(() => import('../components/staff/corrections/CorrectionsTab').then(m => ({ default: m.CorrectionsTab })));
const NewEmployeeTab = lazy(() => import('../components/staff/hr/NewEmployeeTab').then(m => ({ default: m.NewEmployeeTab })));
const DormitoryTab = lazy(() => import('../components/staff/dormitory/DormitoryTab').then(m => ({ default: m.DormitoryTab })));
const DeductionsTab = lazy(() => import('../components/staff/deductions/DeductionsTab').then(m => ({ default: m.DeductionsTab })));

export const StaffControlHubPage: FC = () => {
  const { isAdmin, canEditPage, canViewPage } = useAuth();
  const [searchParams] = useSearchParams();

  // Вкладка «Новый сотрудник» требует оба права: создание идёт существующим
  // POST /api/employees (edit на /staff-control), профиль и сканы пишет HR API
  // (edit на ключ «Реквизиты»). Проверить только одно — значит пустить человека
  // в мастер, где он упрётся в 403 на последнем шаге.
  const canCreateEmployee = isAdmin || canEditPage('/staff-control');
  const hasHrEdit = isAdmin || canEditPage('/staff-control/hr-profiles');
  const hrCatalogQuery = useQuery({
    queryKey: ['hr-catalog'],
    queryFn: () => hrProfileService.getCatalog(),
    enabled: canCreateEmployee && (isAdmin || canViewPage('/staff-control/hr-profiles')),
    staleTime: 30 * 60_000,
    retry: false,
  });
  // Гейт по флагу раскатки обязателен здесь, а не только в HubShell: canViewPage
  // отдаёт админу true на любом ключе, поэтому иначе вкладка появилась бы у всех
  // администраторов сразу после деплоя, в обход hr_profiles_enabled.
  const newEmployeeTabAvailable = canCreateEmployee && hasHrEdit && hrCatalogQuery.data?.enabled === true;

  const tabs = useMemo<IHubTab[]>(() => [
    {
      key: 'roster',
      label: 'Текущие сотрудники',
      accessPath: '/staff-control',
      icon: Users,
      render: () => <StaffControlPage />,
    },
    {
      key: 'hiring',
      label: 'Заявки на поиск сотрудников',
      // Бланки заявок на приём (миграции 399, 401) — вид «Приём на работу» внутри вкладки, отдельной вкладки нет.
      // Ключ бланков решает сервер (флаг + охват), админу он сам не открывается; только с ним — одни бланки.
      accessPath: ['/staff-control/hiring', HIRING_ONBOARDING_PAGE],
      icon: Briefcase,
      render: () => <HiringRequestsBoard />,
    },
    {
      key: 'weekends',
      label: 'Выходные',
      accessPath: '/staff-control/weekends',
      icon: CalendarOff,
      render: () => <WeekendsTab />,
    },
    {
      key: 'corrections',
      label: 'Корректировки',
      accessPath: '/staff-control/corrections',
      icon: ClipboardCheck,
      render: () => <CorrectionsTab />,
    },
    ...(newEmployeeTabAvailable ? [{
      key: 'new-employee',
      label: 'Новый сотрудник',
      accessPath: '/staff-control/hr-profiles',
      icon: UserPlus,
      render: () => <NewEmployeeTab />,
    } satisfies IHubTab] : []),
    {
      key: 'dormitory',
      label: 'Проживание',
      accessPath: '/staff-control/dormitory',
      icon: BedDouble,
      render: () => <DormitoryTab />,
    },
    {
      key: 'deductions',
      label: 'Удержания',
      accessPath: '/staff-control/deductions',
      icon: CircleMinus,
      render: () => <DeductionsTab />,
    },
  ], [newEmployeeTabAvailable]);

  // ?form=<id> без состояния перехода (F5 на открытом бланке, скопированная ссылка) — бланк приёма во вкладке
  // «Заявки на поиск»: открыть её, а не «Текущих сотрудников». Действует только при маунте хаба.
  const defaultTab = searchParams.has('form') ? 'hiring' : 'roster';

  // persistInUrl={false}: StaffControlPage перезаписывает query string (dept/q/schedule)
  // и затирает ?tab=, что при URL-вкладках давало цикл навигации (Throttling navigation).
  return <HubShell tabs={tabs} defaultTab={defaultTab} persistInUrl={false} />;
};
