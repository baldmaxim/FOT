import { useCallback, useEffect, useId, useMemo, useRef, useState, type FC, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, X } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';

import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import {
  payrollService,
  type IAssignTermsPayload,
  type IPayrollTermsRow,
} from '../../services/payrollService';
import { usePayrollCardExport } from '../../hooks/usePayrollCardExport';
import { usePayrollCalc } from '../../hooks/usePayrollCalc';
import { usePayrollPaid } from '../../hooks/usePayrollPaid';
import { usePayrollTermsForm } from '../../hooks/usePayrollTermsForm';
import { useSettlementCapability } from '../../hooks/usePayrollSettlements';
import { moscowCurrentMonth, shiftMonth } from '../../utils/moscowDate';
import { payrollMonthOptions } from '../../utils/payrollAccruals';
import { travelAllowance } from '../../utils/payrollRates';
import { payrollFieldId, payrollRowCategory, toInputValue } from '../../utils/payrollTermsForm';
import { employeeCardPath, type IPayrollCardView, type PayrollCardTab } from '../../utils/payrollViews';
import { MonthsPicker } from '../ui/MonthsPicker';
import { PayrollPaidTable } from './PayrollPaidTable';
import { PayrollDismissalOrders } from './PayrollDismissalOrders';
import { PayrollTermsFields } from './PayrollTermsFields';
import { EmployeeVacationSection } from './EmployeeVacationSection';
import { PaidHistoryPanel } from './PaidHistoryPanel';
import { SalaryHistorySection } from './SalaryHistorySection';
import { StaffDeductionsList } from './StaffDeductionsList';
import { PlannedSupplementsList } from './PlannedSupplementsList';
import { EmployeeSettlementsPanel } from './EmployeeSettlementsPanel';
import modal from './PayrollModal.module.css';
import styles from './EmployeePayrollDetails.module.css';

const CARD_TABS: ReadonlyArray<{ key: PayrollCardTab; label: string }> = [
  { key: 'terms', label: 'Условия' },
  { key: 'history', label: 'Зарплата' },
  { key: 'settlements', label: 'Взаиморасчёты' },
];

interface IEmployeePayrollDetailsProps {
  row: IPayrollTermsRow;
  defaultDate: string;
  /**
   * Окно сотрудника на «Расчётах» (true): условия вносятся и сохраняются; компенсация, плановые доплаты и удержание —
   * только показ; «Оплачено» и выбора месяцев нет.
   * Вкладка «Подробно» (false) — только просмотр: Категория, оклад · премия · итого, «Оплачено», плановые доплаты,
   * история, отпуска; кнопок нет.
   */
  editable?: boolean;
  /** Класс корня: в окне «Расчётов» — без своей рамки. */
  className?: string;
  /** Вкладка «Подробно» открыта. Скрытая карточка остаётся смонтированной — введённое не теряется. */
  active: boolean;
  /** «Отмена» / «Закрыть» (только editable): карточка закрывается. */
  onClose?: () => void;
  /**
   * Условия сохранены (только editable). onScreen — карточка ещё на экране; иначе её успели закрыть
   * или открыли другого сотрудника — только закрыть устаревшую карточку этого.
   */
  onSaved?: (employeeId: number, onScreen: boolean) => void;
  /** Месяцы и вкладка при возврате с карточки посещаемости (только «Подробно»). */
  initialView?: IPayrollCardView;
  /** Клик по ФИО (только «Подробно»): запомнить, что показать при возврате. */
  onLeaveToEmployeeCard?: (view: IPayrollCardView) => void;
  /** Клик по ФИО в окне «Расчётов»: табель сотрудника в этой же вкладке; вкладка карточки — для возврата. */
  onLeaveToTimesheet?: (tab: PayrollCardTab) => void;
}

/**
 * Карточка сотрудника раздела «Зарплата» — окно на «Расчётах» (editable) и вкладка «Подробно» (только просмотр).
 * В окне: условия оплаты (вид оплаты, оклад, премия), компенсация, плановая доплата; «Сохранить» пишет условия.
 * «Удержание» — только показ удержаний сотрудника (вносят в «Справочнике» и у кадров, миграция 321).
 * В «Подробно»: Категория, действующие оклад · премия · итого и «Оплачено», без полей и кнопок.
 * Ниже — свёрнутая справка: история изменений и отпуска (в «Подробно» — только строка-сводка); грузится отдельно,
 * её ошибки форму не блокируют.
 * Под шапкой вкладки: «Условия» (всё перечисленное) и «История выплат» (PaidHistoryPanel) — внутри карточки,
 * без своего окна. «Экспорт» в шапке — xlsx с условиями и историей выплат (usePayrollCardExport).
 * «Оплачено» (только «Подробно») — только чтение: суммы приходят из 1С; над ними «К выплате (ФОТ)» — расчёт по
 * закрытому табелю. Категория — по отделу, в окне её можно сменить (сохраняется с условиями). Месяцы у ФИО
 * (один или несколько) задают таблицу «Оплачено».
 * ФИО в «Подробно» — ссылка на карточку посещаемости в этой же вкладке браузера; только администратору: у него охват
 * «Зарплаты» и карточки один, а у остальных карточка могла бы отказать и показать пустую страницу. В окне «Расчётов»
 * ФИО — кнопка табеля «По сотруднику» (тоже только администратору): кнопкой, а не ссылкой, — в новой вкладке не
 * открыть; несохранённый ввод — сперва вопрос, во время сохранения не нажать.
 */
export const EmployeePayrollDetails: FC<IEmployeePayrollDetailsProps> = ({
  row,
  defaultDate,
  editable = false,
  className,
  active,
  onClose,
  onSaved,
  initialView,
  onLeaveToEmployeeCard,
  onLeaveToTimesheet,
}) => {
  const { canEditPage, canViewPage, isAdmin } = useAuth();
  const location = useLocation();
  const { success, error: showError } = useToast();
  const queryClient = useQueryClient();
  const titleId = useId();
  const idPrefix = useId();
  const nameRef = useRef<HTMLHeadingElement>(null);
  // Право на страницу и скоуп правки этого сотрудника (can_edit нет у старого бэкенда — решит сервер).
  const canEdit = editable && canEditPage('/salary/terms') && row.can_edit !== false;
  const form = usePayrollTermsForm({ row, defaultDate });
  // «Сегодня» — на момент открытия карточки: defaultDate фиксируется при входе в раздел и через
  // границу месяца без перезагрузки устарел бы.
  const [currentMonth] = useState(moscowCurrentMonth);
  // Выбор месяцев ждёт окно по возрастанию; payrollMonthOptions отдаёт от текущего назад. Все месяцы окна доступны:
  // за месяц без сумм 1С есть «К выплате (ФОТ)» по закрытому табелю.
  const monthOptions = useMemo(() => [...payrollMonthOptions(currentMonth)].reverse(), [currentMonth]);
  // По умолчанию — прошлый месяц: текущий табель ещё не закрыт.
  const defaultMonth = shiftMonth(currentMonth, -1);
  // На возврате с карточки посещаемости: месяц мог выйти из окна (страницу перезагрузили после смены месяца).
  const [pickedMonths, setPickedMonths] = useState<string[] | null>(() => {
    const valid = initialView?.months?.filter(month => monthOptions.includes(month));
    return valid?.length ? valid : null;
  });
  const months = useMemo(() => pickedMonths ?? [defaultMonth], [pickedMonths, defaultMonth]);
  const paid = usePayrollPaid(row.employee_id, months, !editable);
  const calc = usePayrollCalc(row.employee_id, months, !editable);
  const meta = [row.department_name, row.position_name].filter(Boolean).join(' · ');
  const fullName = row.full_name ?? 'Сотрудник';
  const canOpenEmployeeCard = !editable && isAdmin && canViewPage('/employees');
  const canOpenTimesheet = editable && isAdmin && canViewPage('/timesheet') && onLeaveToTimesheet !== undefined;
  const tabsId = useId();
  const [tab, setTab] = useState<PayrollCardTab>(initialView?.tab ?? 'terms');
  // История монтируется при первом открытии вкладки и дальше остаётся: выбранный месяц и прокрутка целы.
  const [historyMounted, setHistoryMounted] = useState(initialView?.tab === 'history');
  // «Взаиморасчёты» (миграция 416) — тем, кто видит журнал ведомостей 1С; грузится при первом открытии.
  const settlementsVisible = useSettlementCapability().data?.can_view === true;
  const cardTabs = settlementsVisible ? CARD_TABS : CARD_TABS.filter(item => item.key !== 'settlements');
  const [settlementsMounted, setSettlementsMounted] = useState(initialView?.tab === 'settlements');
  const tabRefs = useRef<Partial<Record<PayrollCardTab, HTMLButtonElement | null>>>({});
  const { exporting, exportCard } = usePayrollCardExport(row, defaultDate, currentMonth);
  const tabId = (key: PayrollCardTab) => `${tabsId}-tab-${key}`;
  const panelId = (key: PayrollCardTab) => `${tabsId}-panel-${key}`;

  const selectTab = useCallback((key: PayrollCardTab) => {
    setTab(key);
    if (key === 'history') setHistoryMounted(true);
    if (key === 'settlements') setSettlementsMounted(true);
  }, []);

  // Вкладки — один стоп Tab: между ними стрелки, Home и End (выбор сразу, как по клику).
  const handleTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = cardTabs.findIndex(item => item.key === tab);
    const last = cardTabs.length - 1;
    const moves: Partial<Record<string, number>> = {
      ArrowRight: index === last ? 0 : index + 1,
      ArrowLeft: index === 0 ? last : index - 1,
      Home: 0,
      End: last,
    };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const key = cardTabs[next].key;
    selectTab(key);
    tabRefs.current[key]?.focus();
  };

  // Ответ сервера приходит позже клика: к этому времени вкладку могли сменить, а карточку — закрыть.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
    return () => { activeRef.current = false; };
  }, [active]);

  const saveMutation = useMutation({
    mutationFn: (terms: IAssignTermsPayload) => payrollService.assign(row.employee_id, terms),
    onSuccess: () => {
      // Префикс сбрасывает список, «Расчёты», историю изменений условий и «Оплачено».
      queryClient.invalidateQueries({ queryKey: ['payroll-terms'] });
      success('Условия оплаты назначены: 1');
      onSaved?.(row.employee_id, activeRef.current);
    },
    // Ошибку показывает карточка (ввод не теряется). Тост — если карточки на экране уже нет.
    onError: (err: Error) => {
      if (!activeRef.current) showError(err.message || 'Не удалось назначить условия');
    },
  });
  const saveError = saveMutation.isError
    ? (saveMutation.error?.message || 'Не удалось назначить условия')
    : null;

  // Уход в табель размонтирует окно: введённое без сохранения пропадёт — сперва спросить.
  const handleOpenTimesheet = () => {
    if (!onLeaveToTimesheet || saveMutation.isPending) return;
    if (form.isChanged() && !window.confirm('Изменения не сохранены. Открыть табель без сохранения?')) return;
    onLeaveToTimesheet(tab);
  };

  // В режиме просмотра полей для ввода нет — фокус на ФИО, чтобы Tab шёл по карточке.
  useEffect(() => {
    if (!canEdit) nameRef.current?.focus();
  }, [canEdit]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || saveMutation.isPending) return;
    const { payload, firstInvalid } = form.buildPayload();
    if (!payload) {
      if (firstInvalid) document.getElementById(payrollFieldId(idPrefix, firstInvalid))?.focus();
      return;
    }
    saveMutation.mutate(payload);
  };

  // Enter в поле не отправляет форму: окно сохраняется и закрывается только кнопками.
  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
  };

  return (
    <form
      className={className ? `${styles.details} ${className}` : styles.details}
      onSubmit={handleSubmit}
      onKeyDown={handleKeyDown}
      noValidate
      aria-labelledby={titleId}
    >
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <div className={styles.nameRow}>
            <h2 ref={nameRef} id={titleId} className={styles.name} tabIndex={-1}>
              {canOpenEmployeeCard ? (
                <Link
                  to={employeeCardPath(row.employee_id, months)}
                  state={{ label: 'Зарплата', from: `${location.pathname}${location.search}` }}
                  className={styles.nameLink}
                  onClick={() => onLeaveToEmployeeCard?.({ months: pickedMonths, tab })}
                >
                  {fullName}
                </Link>
              ) : canOpenTimesheet ? (
                <button
                  type="button"
                  className={styles.nameButton}
                  onClick={handleOpenTimesheet}
                  disabled={saveMutation.isPending}
                >
                  {fullName}
                </button>
              ) : fullName}
            </h2>
            {/* Месяцы задают «Оплачено» на «Условиях»; истории они не касаются. */}
            {!editable && (
              <MonthsPicker
                value={months}
                options={monthOptions}
                onChange={setPickedMonths}
                allowAll={false}
                resetValue={[defaultMonth]}
                ariaLabel="Месяцы «Оплачено»"
                className={tab === 'terms' ? styles.monthsTrigger : `${styles.monthsTrigger} ${styles.monthsHidden}`}
              />
            )}
          </div>
          {meta && <p className={styles.meta}>{meta}</p>}
        </div>
        <button
          type="button"
          className={styles.exportButton}
          onClick={() => { void exportCard(); }}
          disabled={exporting}
          aria-busy={exporting}
          aria-label={exporting ? 'Готовим…' : 'Экспорт'}
        >
          <Download size={18} aria-hidden="true" />
          <span className={styles.exportLabel}>{exporting ? 'Готовим…' : 'Экспорт'}</span>
        </button>
        {/* Крестик — как «Отмена»: пока идёт сохранение, не закрыть. */}
        {editable && onClose && (
          <button
            type="button"
            className={modal.closeButton}
            onClick={onClose}
            disabled={saveMutation.isPending}
            aria-label="Закрыть"
          >
            <X size={20} aria-hidden="true" />
          </button>
        )}
      </header>

      {/* Кнопки вкладок — type="button": карточка целиком форма, клик не должен её отправлять. */}
      <div className={styles.tabs} role="tablist" aria-label="Разделы карточки" onKeyDown={handleTabsKeyDown}>
        {cardTabs.map(item => {
          const selected = item.key === tab;
          return (
            <button
              key={item.key}
              ref={element => { tabRefs.current[item.key] = element; }}
              type="button"
              role="tab"
              id={tabId(item.key)}
              aria-selected={selected}
              aria-controls={panelId(item.key)}
              tabIndex={selected ? 0 : -1}
              className={selected ? `${styles.tab} ${styles.tabActive}` : styles.tab}
              onClick={() => selectTab(item.key)}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Скрытые «Условия» остаются смонтированными: введённое и раскрытые блоки не теряются. */}
      <div
        className={styles.body}
        role="tabpanel"
        id={panelId('terms')}
        aria-labelledby={tabId('terms')}
        hidden={tab !== 'terms'}
      >
        {editable && !canEdit && (
          <p className={styles.readOnlyNote}>Только просмотр: нет права менять условия этого сотрудника.</p>
        )}
        <PayrollTermsFields
          form={form}
          idPrefix={idPrefix}
          readOnly={!canEdit}
          category={payrollRowCategory(row)}
          travel={toInputValue(travelAllowance(payrollRowCategory(row), row))}
          autoFocus={canEdit}
          paid={editable ? undefined : (
            <>
              <PayrollDismissalOrders orders={paid.dismissalOrders} />
              <PayrollPaidTable paid={paid} calc={calc} />
            </>
          )}
          stacked
          detailsOnly={!editable}
          termsFrom={row.terms_id ? row.effective_from : null}
          total
          staffDeductions={editable ? <StaffDeductionsList employeeId={row.employee_id} /> : undefined}
          plannedSupplements={<PlannedSupplementsList employeeId={row.employee_id} />}
        />

        <div className={styles.reference}>
          <SalaryHistorySection employeeId={row.employee_id} />
          <EmployeeVacationSection employeeId={row.employee_id} summaryOnly={!editable} />
        </div>
      </div>

      {/* Кнопки в панели истории — type="button": Enter и отправка формы её не касаются. */}
      <div
        className={styles.historyPanel}
        role="tabpanel"
        id={panelId('history')}
        aria-labelledby={tabId('history')}
        hidden={tab !== 'history'}
      >
        {historyMounted && (
          <PaidHistoryPanel employeeId={row.employee_id} toMonth={currentMonth} />
        )}
      </div>

      {settlementsVisible && (
        <div
          className={styles.historyPanel}
          role="tabpanel"
          id={panelId('settlements')}
          aria-labelledby={tabId('settlements')}
          hidden={tab !== 'settlements'}
        >
          {settlementsMounted && <EmployeeSettlementsPanel employeeId={row.employee_id} />}
        </div>
      )}

      {/* В «Подробно» вносить нечего — кнопок нет: к списку — переключателем экранов. На истории — тоже нет. */}
      {editable && tab === 'terms' && (
        <footer className={styles.footer}>
          {saveError && <p className={styles.saveError} role="alert">{saveError}</p>}
          <div className={styles.actions}>
            {/* Пока идёт сохранение, карточку не закрыть: иначе её можно открыть заново со старыми суммами. */}
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={onClose}
              disabled={saveMutation.isPending}
            >
              {canEdit ? 'Отмена' : 'Закрыть'}
            </button>
            {canEdit && (
              <button type="submit" className={styles.primaryButton} disabled={saveMutation.isPending}>
                {saveMutation.isPending ? 'Сохранение…' : 'Сохранить'}
              </button>
            )}
          </div>
        </footer>
      )}
    </form>
  );
};
