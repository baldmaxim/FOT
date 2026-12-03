import { useId, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';

import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipRosterRow,
} from '../../services/payrollPayslipsService';
import { moscowCurrentMonth } from '../../utils/moscowDate';
import { PAYSLIP_ROSTER_COLUMNS, payslipRosterExport } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { ModalShell } from '../ui/ModalShell';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryPanel } from '../ui/registry/RegistryPanel';
import { PayslipsDetail } from './PayslipsDetail';
import { PayslipsPublishBar } from './PayslipsPublishBar';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsModalProps {
  /** Месяц при открытии — последний из выбранных на «Расчётах». */
  initialMonth: string;
  /** Месяцы, которые можно выбрать (по возрастанию) — как у «Расчётов». */
  monthOptions: string[];
  /** «Показать сотрудникам» / «Скрыть от сотрудников» — правка «Расчётов». */
  canPublish: boolean;
  onClose: () => void;
}

const rowKey = (row: IPayslipRosterRow): number => row.employee_id;
const rowLabel = (row: IPayslipRosterRow): string => row.full_name;
const searchText = (row: IPayslipRosterRow): string => row.full_name;
const sendExport = payrollPayslipsService.exportRoster;

/**
 * «Расчёты» → «Расчётные листы»: сотрудники месяца (тот же охват, что у «Расчётов») и когда каждый впервые открыл свой
 * листок в ЛК; клик по строке — листок ровно в том виде, что у сотрудника. С правкой «Расчётов» — «Показать
 * сотрудникам» прошедший месяц (в ЛК виден последний показанный) или «Скрыть от сотрудников».
 */
export const PayslipsModal: FC<IPayslipsModalProps> = ({ initialMonth, monthOptions, canPublish, onClose }) => {
  const titleId = useId();
  const monthLabelId = useId();
  const [month, setMonth] = useState(initialMonth);
  const [opened, setOpened] = useState<IPayslipRosterRow | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [currentMonth] = useState(moscowCurrentMonth);
  const query = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.roster(month),
    queryFn: ({ signal }) => payrollPayslipsService.roster(month, signal),
    // Общий клиент не перезапрашивает при монтировании (App.tsx): окно — всегда свежие просмотры.
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const period = formatMonthLabel(month);
  const buildExport = useMemo(
    () => (rows: ReadonlyArray<IPayslipRosterRow>) => payslipRosterExport(rows, period),
    [period],
  );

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
              <h2 id={titleId} className={modal.title}>Расчётные листы · {period}</h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>

          {opened ? (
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
                  <span id={monthLabelId} className={styles.monthLabel}>Месяц</span>
                  <MonthSelect value={month} options={monthOptions} onChange={setMonth} labelledBy={monthLabelId} className={styles.monthSelect} />
                </div>
                <PayslipsPublishBar month={month} roster={query.data} canPublish={canPublish} currentMonth={currentMonth} />
              </div>
              <RegistryPanel
                label="Расчётные листы"
                columns={PAYSLIP_ROSTER_COLUMNS}
                rows={query.data?.rows}
                isLoading={query.isPending}
                isError={query.isError}
                onRetry={() => { void query.refetch(); }}
                rowKey={rowKey}
                rowLabel={rowLabel}
                searchText={searchText}
                fioSearch
                buildExport={buildExport}
                sendExport={sendExport}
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
