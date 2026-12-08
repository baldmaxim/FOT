import { useCallback, useEffect, useId, useMemo, useState, type FC, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, X } from 'lucide-react';

import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipRosterRow,
} from '../../services/payrollPayslipsService';
import { usePayrollDepartmentsTree } from '../../hooks/usePayrollDepartmentsTree';
import { usePayslipAccess } from '../../hooks/usePayslipAccess';
import { collectDescendantIds, findDepartmentName } from '../../utils/departmentUtils';
import { moscowCurrentMonth } from '../../utils/moscowDate';
import { payslipDepartmentCounts, payslipRosterColumns, payslipRosterExport } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { ModalShell } from '../ui/ModalShell';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import { PayslipsAccessCell } from './PayslipsAccessCell';
import { PayslipsAccessConfirmDialog } from './PayslipsAccessConfirmDialog';
import { PayslipsAccessDepartmentDialog } from './PayslipsAccessDepartmentDialog';
import { PayslipsAccessHeadCheck } from './PayslipsAccessHeadCheck';
import { PayslipsDetail } from './PayslipsDetail';
import { PayslipsToolbar } from './PayslipsToolbar';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsModalProps {
  /** Месяц, если в ЛК не показан ни один (или месяц ЛК не загрузился): последний из выбранных на «Расчётах». */
  initialMonth: string;
  /** Месяцы, которые можно выбрать (по возрастанию) — как у «Расчётов». */
  monthOptions: string[];
  /** Месяц «В личном кабинете» и доступ в ЛК — правка «Расчётов». */
  canEdit: boolean;
  onClose: () => void;
}

const rowKey = (row: IPayslipRosterRow): number => row.employee_id;
const rowLabel = (row: IPayslipRosterRow): string => row.full_name;
const searchText = (row: IPayslipRosterRow): string => row.full_name;
const sendExport = payrollPayslipsService.exportRoster;

/** Открытое поверх списка окно доступа: подтверждение галочки, «Всем сотрудникам» или всего выбранного отдела. */
type TAccessDialog =
  | { kind: 'employee'; row: IPayslipRosterRow; allowed: boolean }
  | { kind: 'all'; enabled: boolean }
  | { kind: 'department'; departmentId: string };

const confirmTexts = (dialog: Exclude<TAccessDialog, { kind: 'department' }>) => {
  if (dialog.kind === 'employee') {
    const { row, allowed } = dialog;
    return {
      title: allowed ? 'Открыть расчётный лист в личном кабинете?' : 'Закрыть расчётный лист в личном кабинете?',
      lead: row.full_name,
      note: !row.has_account
        ? 'У сотрудника нет учётки портала: листок он увидит, когда учётку заведут.'
        : allowed
          ? 'Пункт «Расчётный лист» появится в личном кабинете сотрудника сразу.'
          : 'Пункт «Расчётный лист» пропадёт из личного кабинета сотрудника сразу.',
      confirmLabel: allowed ? 'Открыть доступ' : 'Закрыть доступ',
    };
  }
  return dialog.enabled
    ? {
      title: 'Открыть расчётный лист всем сотрудникам?',
      lead: 'Все сотрудники с учёткой портала',
      note: 'Пункт появится при следующем открытии портала. Галочки строк сохранятся, но не действуют, пока открыто всем.',
      confirmLabel: 'Открыть всем',
    }
    : {
      title: 'Открыть расчётный лист только отмеченным?',
      lead: 'Только сотрудники с галочкой «Доступ в ЛК»',
      note: 'У остальных пункт пропадёт при следующем открытии портала.',
      confirmLabel: 'Только отмеченным',
    };
};

/**
 * «Расчёты» → «Справочник» → «Расчётные листы»: сотрудники месяца (тот же охват, что у «Расчётов») и когда каждый впервые открыл свой
 * листок в ЛК; клик по строке — листок ровно в том виде, что у сотрудника. В строке с поиском: «Расчётный месяц» — что
 * смотрим в окне (открывается на месяце из ЛК), «В личном кабинете» — какой месяц видят сотрудники, «Подразделение» —
 * фильтр таблицы (отдел с бригадами). С правкой «Расчётов» — выбор месяца ЛК (сразу) и доступ к листку через окно
 * подтверждения: галочка в строке, галочка в заголовке «Доступ в ЛК» (весь выбранный отдел) или «Всем сотрудникам».
 * Список и месяц ЛК перечитываются при возврате в окно портала — «Предоставлен» свежий.
 */
export const PayslipsModal: FC<IPayslipsModalProps> = ({ initialMonth, monthOptions, canEdit, onClose }) => {
  const titleId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const [departmentId, setDepartmentId] = useState('');
  const [opened, setOpened] = useState<IPayslipRosterRow | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [dialog, setDialog] = useState<TAccessDialog | null>(null);
  const [currentMonth] = useState(moscowCurrentMonth);
  const access = usePayslipAccess();
  const queryClient = useQueryClient();
  const { structureTree, departments } = usePayrollDepartmentsTree();
  // Общий клиент не перезапрашивает при монтировании и фокусе (App.tsx): окно — всегда свежие месяц ЛК и просмотры,
  // в том числе после возврата из ЛК в другой вкладке.
  const visibleQuery = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.visible,
    queryFn: ({ signal }) => payrollPayslipsService.visibleMonth(signal),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
  // Окно открывается на месяце ЛК; ни одного или ошибка — на месяце «Расчётов»; null — месяц ЛК ещё грузится.
  const month = picked ?? visibleQuery.data?.month ?? (visibleQuery.isPending ? null : initialMonth);
  const query = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.roster(month ?? ''),
    queryFn: ({ signal }) => payrollPayslipsService.roster(month ?? '', signal),
    enabled: month !== null,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
  // refetchOnWindowFocus ловит только возврат на вкладку (visibilitychange); вернулись из другого окна браузера, а вкладка
  // оставалась видна, — тоже перечитать. cancelRefetch: false — не перезапускать уже идущий запрос.
  useEffect(() => {
    const onFocus = () => {
      for (const queryKey of [PAYROLL_PAYSLIPS_KEYS.visible, PAYROLL_PAYSLIPS_KEYS.rosters]) {
        void queryClient.refetchQueries({ queryKey, type: 'active' }, { cancelRefetch: false });
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [queryClient]);
  const period = month ? formatMonthLabel(month) : '';
  const accessAll = query.data?.access_all ?? false;
  const columns = useMemo(() => payslipRosterColumns(accessAll), [accessAll]);
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IPayslipRosterRow>) => payslipRosterExport(rows, period, accessAll),
    [period, accessAll],
  );
  const { pendingIds, busy, setEmployee, setAll, setDepartment } = access;
  const requestEmployee = useCallback(
    (row: IPayslipRosterRow, allowed: boolean) => setDialog({ kind: 'employee', row, allowed }),
    [],
  );
  const cellRenderers = useMemo(() => ({
    access: (row: IPayslipRosterRow): ReactNode => (
      <PayslipsAccessCell
        row={row}
        accessAll={accessAll}
        canEdit={canEdit}
        pending={pendingIds.has(row.employee_id)}
        onRequest={requestEmployee}
      />
    ),
  }), [accessAll, canEdit, pendingIds, requestEmployee]);
  const closeDialog = useCallback(() => setDialog(null), []);

  // «Подразделение»: отдел с бригадами (поддерево, как фильтр «Расчётов» и сервер доступа отделу).
  const subtree = useMemo(
    () => (departmentId ? collectDescendantIds(departments, new Set([departmentId])) : null),
    [departments, departmentId],
  );
  const rows = useMemo(() => {
    const all = query.data?.rows;
    if (!all || !subtree) return all;
    return all.filter(row => row.department_id !== null && subtree.has(row.department_id));
  }, [query.data, subtree]);
  const departmentCounts = useMemo(
    () => (subtree && query.data ? payslipDepartmentCounts(query.data.rows, subtree) : null),
    [query.data, subtree],
  );
  const headerLeads = useMemo(() => {
    if (!departmentCounts) return undefined;
    const departmentName = findDepartmentName(departments, departmentId) ?? 'Подразделение';
    return {
      access: (
        <PayslipsAccessHeadCheck
          counts={departmentCounts}
          departmentName={departmentName}
          accessAll={accessAll}
          enabled={canEdit && !busy}
          onRequest={() => setDialog({ kind: 'department', departmentId })}
        />
      ),
    };
  }, [accessAll, busy, canEdit, departmentCounts, departmentId, departments]);

  // Порталом в body: окно открывается из «Справочника», а его контейнер с transform сузил бы fixed-оверлей до себя.
  return createPortal(
    <ModalShell
      onClose={onClose}
      overlayClassName={modal.overlay}
      containerClassName={styles.container}
      closeOnEscape={!filterOpen && dialog === null}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <>
          <header className={`${modal.header} ${styles.header}`}>
            {/* Окно открывается из «Справочника», как «Без переработки»: стрелка возвращает к нему. */}
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Назад к справочнику">
              <ArrowLeft size={20} aria-hidden="true" />
            </button>
            <div className={modal.headerText}>
              <h2 id={titleId} className={modal.title}>{period ? `Расчётные листы · ${period}` : 'Расчётные листы'}</h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>

          {opened && month ? (
            <div className={modal.body}>
              <PayslipsDetail
                employeeId={opened.employee_id}
                fullName={opened.full_name}
                month={month}
                onBack={() => setOpened(null)}
              />
            </div>
          ) : (
            // data-registry-fill: таблица прокручивается внутри окна, шапка закреплена (RegistryTable.module.css).
            <div className={`${modal.body} ${styles.body}`} data-registry-fill>
              <RegistryPanel
                label="Расчётные листы"
                columns={columns}
                rows={rows}
                isLoading={month === null || query.isPending}
                isError={query.isError}
                onRetry={() => { void query.refetch(); }}
                rowKey={rowKey}
                rowLabel={rowLabel}
                searchText={searchText}
                fioSearch
                buildExport={buildExport}
                sendExport={sendExport}
                cellRenderers={cellRenderers}
                headerLeads={headerLeads}
                searchAside={() => (
                  <PayslipsToolbar
                    month={month}
                    monthOptions={monthOptions}
                    onMonthChange={setPicked}
                    visibleState={visibleQuery.data}
                    currentMonth={currentMonth}
                    fallbackFrom={monthOptions[0] ?? initialMonth}
                    onVisibleChanged={setPicked}
                    departments={departments}
                    departmentsLoading={structureTree.isPending}
                    departmentsError={structureTree.isError}
                    onDepartmentsRetry={() => { void structureTree.refetch(); }}
                    departmentId={departmentId}
                    onDepartmentChange={setDepartmentId}
                    accessAll={query.data?.access_all}
                    canEdit={canEdit}
                    busy={busy}
                    onRequestAll={enabled => setDialog({ kind: 'all', enabled })}
                  />
                )}
                onRowClick={setOpened}
                raisedFilters
                onFilterOpenChange={setFilterOpen}
                viewKey="payroll-payslips"
              />
            </div>
          )}

          {dialog && dialog.kind !== 'department' && (
            <PayslipsAccessConfirmDialog
              {...confirmTexts(dialog)}
              onConfirm={() => {
                if (dialog.kind === 'employee') void setEmployee(dialog.row, dialog.allowed);
                else void setAll(dialog.enabled);
              }}
              onClose={closeDialog}
            />
          )}
          {dialog?.kind === 'department' && month && query.data && (
            <PayslipsAccessDepartmentDialog
              month={month}
              departmentId={dialog.departmentId}
              rows={query.data.rows}
              busy={busy}
              onSubmit={(departmentId, allowed) => setDepartment(month, departmentId, allowed)}
              onClose={closeDialog}
            />
          )}
        </>
      )}
    </ModalShell>,
    document.body,
  );
};
