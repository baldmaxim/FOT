import { type FC, useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { EmployeePayslip } from '../../components/employee/EmployeePayslip';
import { PayslipDownloadButton } from '../../components/employee/PayslipDownloadButton';
import { employeePayslipService, type EmployeePayslip as Payslip } from '../../services/employeePayslipService';
import { formatPayslipViewedAt, formatVacationDays } from '../../utils/employeePayslip';
import { formatDate } from '../../utils/formatMoney';
import { moscowTodayIso } from '../../utils/moscowDate';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import styles from './PayslipPage.module.css';

const SUMMARY_KEY = ['my-payslip', 'summary'] as const;

/** Ошибка загрузки с «Повторить». */
const LoadError: FC<{ onRetry: () => void }> = ({ onRetry }) => (
  <div className={styles.error} role="alert">
    <span>Не удалось загрузить расчётный лист</span>
    <button type="button" className={styles.retry} onClick={onRetry}>Повторить</button>
  </div>
);

const monthKey = (month: string) => ['my-payslip', 'month', month] as const;

/** Запрос листка месяца — один на страницу: его же читает кнопка «Скачать». */
const monthQuery = (month: string) => ({
  queryKey: monthKey(month),
  queryFn: () => employeePayslipService.getMonth(month),
  staleTime: 5 * 60_000,
});

/**
 * Листок месяца: готов / ещё не готов / ошибка. Готовый листок, который сотрудник ещё не открывал, отмечается
 * просмотренным (первый раз — время сохраняет сервер) — и под сальдо появляется «Предоставлен …».
 */
const MonthPayslip: FC<{ month: string }> = ({ month }) => {
  const queryClient = useQueryClient();
  const query = useQuery(monthQuery(month));
  const unviewed = query.data?.state === 'ready' && query.data.viewed_at === null;
  // Одна попытка на показ: ошибка отметки листок не прячет, повтор — при следующем открытии страницы.
  const markedRef = useRef(false);
  useEffect(() => {
    if (!unviewed || markedRef.current) return;
    markedRef.current = true;
    employeePayslipService.markViewed(month)
      .then(viewedAt => {
        queryClient.setQueryData<Payslip>(monthKey(month), prev => (
          prev?.state === 'ready' ? { ...prev, viewed_at: viewedAt } : prev
        ));
      })
      .catch((err: unknown) => {
        console.error('Отметка просмотра расчётного листа не сохранилась:', err);
      });
  }, [unviewed, month, queryClient]);

  if (query.isPending) return <p className={styles.hint}>Загрузка…</p>;
  if (query.isError) return <LoadError onRetry={() => { void query.refetch(); }} />;
  if (query.data.state === 'not_ready') {
    return <p className={styles.empty}>Расчёт за {formatMonthLabel(month).toLowerCase()} ещё не готов</p>;
  }
  const viewedAt = query.data.viewed_at ? formatPayslipViewedAt(query.data.viewed_at) : null;
  return <EmployeePayslip payslip={query.data} note={viewedAt ? `Предоставлен ${viewedAt}` : null} />;
};

/**
 * ЛК «Расчётный лист»: «Скачать» (PDF), остаток отпуска на сегодня и листок последнего оплаченного месяца — того, что зарплатный отдел
 * показал сотрудникам (выбора месяца нет, решение 03.12.2026). Сотрудник — только свой (сервер берёт его из сессии);
 * видна страница списку employee_payslip_access или всем по настройке (миграция 353).
 */
export const PayslipPage: FC = () => {
  const summary = useQuery({
    queryKey: SUMMARY_KEY,
    queryFn: () => employeePayslipService.getSummary(),
    staleTime: 5 * 60_000,
  });
  const shownMonth = summary.data?.months[0] ?? null;
  const slip = useQuery({ ...monthQuery(shownMonth ?? ''), enabled: shownMonth !== null });
  const readySlip = slip.data?.state === 'ready' ? slip.data : null;

  if (summary.isPending) return <div className={styles.page}><p className={styles.hint}>Загрузка…</p></div>;
  if (summary.isError) {
    return <div className={styles.page}><LoadError onRetry={() => { void summary.refetch(); }} /></div>;
  }

  const { months, vacation } = summary.data;
  const month = months[0] ?? null;
  const vacationDate = vacation && vacation.until !== moscowTodayIso() ? `на ${formatDate(vacation.until)}` : 'на сегодня';

  return (
    <div className={styles.page}>
      {(vacation || readySlip) && (
        <div className={styles.toolbar}>
          {readySlip && <PayslipDownloadButton payslip={readySlip} />}
          {vacation && (
            <section className={styles.vacation} aria-label="Остаток отпуска">
              <span className={styles.vacationLabel}>Остаток отпуска {vacationDate}</span>
              <span className={styles.vacationValue}>{formatVacationDays(vacation.days)} дн.</span>
            </section>
          )}
        </div>
      )}

      {month === null ? (
        <p className={styles.empty}>Расчётных листов пока нет</p>
      ) : (
        <MonthPayslip month={month} />
      )}
    </div>
  );
};
