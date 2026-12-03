import { useId, useMemo, useState, type FC, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';

import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipRosterRow,
} from '../../services/payrollPayslipsService';
import { moscowCurrentMonth } from '../../utils/moscowDate';
import { payslipRosterColumns, payslipRosterExport } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { ModalShell } from '../ui/ModalShell';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import { PayslipsAccessBar } from './PayslipsAccessBar';
import { PayslipsAccessCell } from './PayslipsAccessCell';
import { PayslipsDetail } from './PayslipsDetail';
import { PayslipsVisibleMonth } from './PayslipsVisibleMonth';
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

/**
 * «Расчёты» → «Расчётные листы»: сотрудники месяца (тот же охват, что у «Расчётов») и когда каждый впервые открыл свой
 * листок в ЛК; клик по строке — листок ровно в том виде, что у сотрудника. Два выбора: «Расчётный месяц» — что смотрим в окне
 * (открывается на месяце из ЛК), «В личном кабинете» — какой месяц видят сотрудники. С правкой «Расчётов» — выбор
 * месяца ЛК и доступ к листку: галочка в строке или «Всем сотрудникам». Всё — сразу, без подтверждений.
 */
export const PayslipsModal: FC<IPayslipsModalProps> = ({ initialMonth, monthOptions, canEdit, onClose }) => {
  const titleId = useId();
  const monthLabelId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const [opened, setOpened] = useState<IPayslipRosterRow | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [currentMonth] = useState(moscowCurrentMonth);
  // Общий клиент не перезапрашивает при монтировании (App.tsx): окно — всегда свежие месяц ЛК и просмотры.
  const visibleQuery = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.visible,
    queryFn: ({ signal }) => payrollPayslipsService.visibleMonth(signal),
    staleTime: 0,
    refetchOnMount: 'always',
  });
  // Окно открывается на месяце ЛК; ни одного или ошибка — на месяце «Расчётов»; null — месяц ЛК ещё грузится.
  const month = picked ?? visibleQuery.data?.month ?? (visibleQuery.isPending ? null : initialMonth);
  const query = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.roster(month ?? ''),
    queryFn: ({ signal }) => payrollPayslipsService.roster(month ?? '', signal),
    enabled: month !== null,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const period = month ? formatMonthLabel(month) : '';
  const accessAll = query.data?.access_all ?? false;
  const columns = useMemo(() => payslipRosterColumns(accessAll), [accessAll]);
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IPayslipRosterRow>) => payslipRosterExport(rows, period, accessAll),
    [period, accessAll],
  );
  const cellRenderers = useMemo(() => ({
    access: (row: IPayslipRosterRow): ReactNode => <PayslipsAccessCell row={row} accessAll={accessAll} canEdit={canEdit} />,
  }), [accessAll, canEdit]);

  return (
    <ModalShell
      onClose={onClose}
      overlayClassName={modal.overlay}
      containerClassName={styles.container}
      closeOnEscape={!filterOpen}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <>
          <header className={modal.header}>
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
              <div className={styles.toolbar}>
                <div className={styles.monthField}>
                  <span id={monthLabelId} className={styles.monthLabel}>Расчётный месяц</span>
                  <MonthSelect
                    value={month ?? ''}
                    options={monthOptions}
                    onChange={setPicked}
                    disabled={month === null}
                    labelledBy={monthLabelId}
                    className={styles.monthSelect}
                  />
                </div>
                <PayslipsVisibleMonth
                  state={visibleQuery.data}
                  canEdit={canEdit}
                  currentMonth={currentMonth}
                  fallbackFrom={monthOptions[0] ?? initialMonth}
                  onChanged={setPicked}
                />
                <PayslipsAccessBar roster={query.data} canEdit={canEdit} />
              </div>
              <RegistryPanel
                label="Расчётные листы"
                columns={columns}
                rows={query.data?.rows}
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
                onRowClick={setOpened}
                raisedFilters
                onFilterOpenChange={setFilterOpen}
                viewKey="payroll-payslips"
              />
            </div>
          )}
        </>
      )}
    </ModalShell>
  );
};
