import { useCallback, useId, useMemo, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { payrollFssService, type IFssLine } from '../../services/payrollFssService';
import { payoutMonthChoices, type IPayoutLineEmployee } from '../../utils/payroll1cEdit';
import {
  fssLineDraftOf,
  fssSourceText,
  fssTickBlockedReason,
  invalidateFssQueries,
  parseFssLineDraft,
  type FssLineField,
  type IFssLineDraft,
} from '../../utils/payrollFss';
import { ClearableInput } from '../ui/ClearableInput';
import { DateInput } from '../ui/DateInput';
import { EmployeeSearchField } from '../ui/EmployeeSearchField';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryFormModal } from '../ui/registry/RegistryFormModal';
import styles from '../ui/registry/RegistryFormModal.module.css';

interface IFssLineFormProps {
  registryId: number;
  /** Ревизия реестра, которую видит пользователь. */
  revision: number;
  /** Период реестра (YYYY-MM): вокруг него — выбор месяца отражения. */
  registryPeriod: string;
  line: IFssLine;
  /** edit — ✎ строки; copy — «Копировать»: новая строка той же группы (корень — строка 1С). */
  mode: 'edit' | 'copy';
  onClose: () => void;
}

const employeeOf = (line: IFssLine): IPayoutLineEmployee | null => (
  line.employee_id === null ? null : { id: line.employee_id, full_name: line.employee_name ?? `Сотрудник ${line.employee_id}` }
);

/**
 * «Реестры ФСС» → реестр → ✎ строки или «Копировать»: даты оплаты, дни, «Всего», НДФЛ, «К выплате», галочка «Отражать
 * в ЗП» и месяц отражения. Строка с галочкой вычитается из «Остатка к выплате» этого месяца; без галочки — только
 * справочно. Сотрудника меняют только у строки 1С (копии следуют за ней): галочки строки и копий тогда снимаются —
 * отметить заново после сохранения. Копия — часть больничного (сотрудник часть дней работал): по строке 1С со всеми
 * копиями отметить можно не больше её «к выплате» по 1С, это проверяет сервер.
 */
export const FssLineForm: FC<IFssLineFormProps> = ({ registryId, revision, registryPeriod, line, mode, onClose }) => {
  const errorId = useId();
  const employeeLabelId = useId();
  const monthLabelId = useId();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<IFssLineDraft>(() => fssLineDraftOf(line, mode === 'copy' ? false : line.reflect_in_salary));
  const [employee, setEmployee] = useState<IPayoutLineEmployee | null>(() => employeeOf(line));
  const [error, setError] = useState<{ field: FssLineField | 'employee' | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  // Одна операция на окно: повтор «Сохранить» после обрыва связи сервер узнаёт и вторую копию не делает.
  const [operationId] = useState(() => crypto.randomUUID());
  const monthOptions = useMemo(() => {
    const choices = payoutMonthChoices(registryPeriod);
    return choices.includes(line.reflect_month) ? choices : [...choices, line.reflect_month].sort();
  }, [registryPeriod, line.reflect_month]);

  const canChangeEmployee = mode === 'edit' && line.line_kind === '1c';
  const employeeChanged = (employee?.id ?? null) !== line.employee_id;
  const tickBlocked = employeeChanged
    ? 'Сотрудник сменится — галочки строки и её копий снимутся. Отметьте после сохранения'
    : fssTickBlockedReason(line);
  const reflect = draft.reflect && tickBlocked === null;
  const source = fssSourceText(line);
  const searchEmployees = useCallback(
    (term: string, signal: AbortSignal) => payrollFssService.searchEmployees(term, draft.reflectMonth, signal),
    [draft.reflectMonth],
  );
  const employeeNote = useCallback((option: IPayoutLineEmployee): string | null => {
    if (option.eligible === false) return 'В этом месяце — у подрядчика';
    return option.dismissed ? 'Уволен' : null;
  }, []);
  const isEmployeeDisabled = useCallback((option: IPayoutLineEmployee) => option.eligible === false, []);

  const set = <K extends keyof IFssLineDraft>(key: K, value: IFssLineDraft[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    setError(null);
  };
  const invalid = (field: FssLineField) => error?.field === field || undefined;
  const dateClass = (field: FssLineField): string => (
    error?.field === field ? `${styles.dateInput} ${styles.dateInvalid}` : styles.dateInput
  );
  const describedBy = error ? errorId : undefined;

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseFssLineDraft({ ...draft, reflect });
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = mode === 'copy'
        ? await payrollFssService.copyLine(registryId, line.id, operationId, revision, parsed.payload)
        : await payrollFssService.editLine(
          registryId, line.id, revision, parsed.payload, canChangeEmployee && employeeChanged ? employee?.id ?? null : undefined,
        );
      await invalidateFssQueries(queryClient);
      if (result.action === 'unchanged') toast.info('Без изменений');
      else toast.success(mode === 'copy' ? 'Копия добавлена' : 'Строка сохранена');
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidateFssQueries(queryClient);
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  const name = line.employee_name ?? line.full_name_1c;
  return (
    <RegistryFormModal
      title={mode === 'copy' ? `Копия строки ${line.root_line_no ?? line.line_no}: ${name}` : `Строка ${line.line_no}: ${name}`}
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      submitLabel={mode === 'copy' ? 'Добавить копию' : undefined}
      raised
    >
      {source && <p className={styles.hint}>{source}</p>}
      {mode === 'copy' && (
        <p className={styles.hint}>
          Копия — часть больничного, которую отразить в зарплате: укажите дни и суммы. Строка 1С не меняется.
        </p>
      )}

      {canChangeEmployee ? (
        <div className={styles.field} role="group" aria-labelledby={employeeLabelId}>
          <span id={employeeLabelId} className={styles.label}>Сотрудник ФОТ</span>
          <EmployeeSearchField<IPayoutLineEmployee>
            value={employee}
            onChange={value => { setEmployee(value); setError(null); }}
            search={searchEmployees}
            isDisabled={isEmployeeDisabled}
            note={employeeNote}
            disabled={saving}
            invalid={error?.field === 'employee'}
          />
        </div>
      ) : (
        <div className={styles.field}>
          <span className={styles.label}>Сотрудник ФОТ</span>
          <span className={`${styles.fixed} ${line.employee_id === null ? styles.muted : ''}`}>
            {line.employee_name ?? 'Не выбран — у строки 1С'}
          </span>
        </div>
      )}

      {/* Не <label>: внутри поля даты — кнопка календаря, клик по подписи открыл бы её. */}
      <div className={styles.dates}>
        <div className={styles.field}>
          <span className={styles.label}>Оплата с</span>
          <DateInput value={draft.dateFrom} onChange={value => set('dateFrom', value)} className={dateClass('date_from')} disabled={saving} />
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Оплата по</span>
          <DateInput value={draft.dateTo} onChange={value => set('dateTo', value)} className={dateClass('date_to')} disabled={saving} />
        </div>
      </div>

      <div className={styles.dates}>
        <label className={styles.field}>
          <span className={styles.label}>Дней</span>
          <ClearableInput
            value={draft.days}
            onValueChange={value => set('days', value)}
            inputMode="numeric"
            autoComplete="off"
            disabled={saving}
            aria-invalid={invalid('days')}
            aria-describedby={describedBy}
            clearLabel="Очистить дни"
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Всего, ₽</span>
          <ClearableInput
            value={draft.amountGross}
            onValueChange={value => set('amountGross', value)}
            inputMode="decimal"
            autoComplete="off"
            disabled={saving}
            aria-invalid={invalid('amount_gross')}
            aria-describedby={describedBy}
            clearLabel="Очистить «Всего»"
          />
        </label>
      </div>

      <div className={styles.dates}>
        <label className={styles.field}>
          <span className={styles.label}>НДФЛ, ₽</span>
          <ClearableInput
            value={draft.ndfl}
            onValueChange={value => set('ndfl', value)}
            inputMode="decimal"
            autoComplete="off"
            disabled={saving}
            aria-invalid={invalid('ndfl')}
            aria-describedby={describedBy}
            clearLabel="Очистить НДФЛ"
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>К выплате, ₽</span>
          <ClearableInput
            value={draft.amount}
            onValueChange={value => set('amount', value)}
            inputMode="decimal"
            autoComplete="off"
            disabled={saving}
            aria-invalid={invalid('amount')}
            aria-describedby={describedBy}
            clearLabel="Очистить «К выплате»"
          />
        </label>
      </div>

      <label className={styles.check}>
        <input
          type="checkbox"
          checked={reflect}
          onChange={event => set('reflect', event.target.checked)}
          disabled={saving || tickBlocked !== null}
        />
        <span>Отражать в ЗП — вычесть «К выплате» из «Остатка к выплате»</span>
      </label>
      {tickBlocked && <p className={styles.hint}>{tickBlocked}</p>}

      <div className={styles.field}>
        <span id={monthLabelId} className={styles.label}>Месяц для отражения</span>
        <MonthSelect
          value={draft.reflectMonth}
          options={monthOptions}
          onChange={value => set('reflectMonth', value)}
          disabled={saving}
          invalid={error?.field === 'reflect_month'}
          labelledBy={monthLabelId}
          describedBy={describedBy}
          className={styles.select}
        />
      </div>
    </RegistryFormModal>
  );
};
