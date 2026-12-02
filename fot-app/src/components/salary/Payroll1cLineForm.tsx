import { useCallback, useId, useMemo, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { payroll1cPayoutsService, type IPayoutJournalLine } from '../../services/payroll1cPayoutsService';
import {
  invalidatePayoutQueries,
  lineDraftOf,
  parseLineDraft,
  PAYOUT_BASIS_MAX,
  PAYOUT_NAME_MAX,
  payoutMonthChoices,
  type IPayoutLineDraft,
  type IPayoutLineEmployee,
  type PayoutEditField,
} from '../../utils/payroll1cEdit';
import { isAddedPayoutLine } from '../../utils/payroll1cJournal';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { ClearableInput } from '../ui/ClearableInput';
import { EmployeeSearchField } from '../ui/EmployeeSearchField';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryFormModal } from '../ui/registry/RegistryFormModal';
import styles from '../ui/registry/RegistryFormModal.module.css';
import journalStyles from './Payroll1cJournal.module.css';

interface IPayroll1cLineFormProps {
  documentId: number;
  /** Ревизия ведомости, которую видит пользователь. */
  revision: number;
  /** Период ведомости (YYYY-MM): вокруг него — выбор месяца строки. */
  docPeriod: string;
  line: IPayoutJournalLine;
  /** Сотрудники с другими строками в ведомости: добавленного (389) на них не переставить. */
  takenEmployeeIds?: ReadonlySet<number>;
  onClose: () => void;
}

const NO_TAKEN: ReadonlySet<number> = new Set();

/**
 * «Ведомости 1С» → ведомость → ✎ строки: ФИО в 1С, сотрудник ФОТ (крестик — без сотрудника; подрядчика в месяце строки
 * выбрать нельзя), месяц, сумма и основание. Сумма ведомости меняется на ту же разницу. Сотрудник и месяц — решения ФОТ:
 * новая версия ведомости из 1С их сохранит, сумму — если строка в 1С та же, остальное заменит данными 1С. Добавленный
 * в ФОТ (389) остаётся при любой новой версии: без «ФИО в 1С»,
 * сотрудник обязателен, сумма от нуля, «Удалить» — итог ведомости меньше на его сумму.
 */
export const Payroll1cLineForm: FC<IPayroll1cLineFormProps> = ({
  documentId, revision, docPeriod, line, takenEmployeeIds = NO_TAKEN, onClose,
}) => {
  const added = isAddedPayoutLine(line);
  const errorId = useId();
  const employeeLabelId = useId();
  const monthLabelId = useId();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<IPayoutLineDraft>(() => lineDraftOf(line));
  const [error, setError] = useState<{ field: PayoutEditField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const monthOptions = useMemo(() => payoutMonthChoices(docPeriod), [docPeriod]);
  // Кандидаты — для месяца строки: подрядчик в этом месяце неактивен.
  const searchEmployees = useCallback(
    (term: string, signal: AbortSignal) => payroll1cPayoutsService.searchEmployees(term, draft.month, signal),
    [draft.month],
  );

  // Добавленного не переставить на того, у кого уже есть строка в ведомости.
  const isDisabled = useCallback((employee: IPayoutLineEmployee): boolean => (
    employee.eligible === false || (added && employee.id !== line.employee_id && takenEmployeeIds.has(employee.id))
  ), [added, line.employee_id, takenEmployeeIds]);
  const employeeNote = useCallback((employee: IPayoutLineEmployee): string | null => {
    if (added && employee.id !== line.employee_id && takenEmployeeIds.has(employee.id)) return 'Уже в ведомости';
    if (employee.eligible === false) return 'В этом месяце — у подрядчика';
    return employee.dismissed ? 'Уволен' : null;
  }, [added, line.employee_id, takenEmployeeIds]);

  const set = <K extends keyof IPayoutLineDraft>(key: K, value: IPayoutLineDraft[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    setError(null);
  };
  const invalid = (field: PayoutEditField) => error?.field === field || undefined;
  const describedBy = error ? errorId : undefined;

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseLineDraft(draft, added);
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await payroll1cPayoutsService.editLine(documentId, line.line_no, revision, parsed.payload);
      await invalidatePayoutQueries(queryClient);
      if (result.action === 'unchanged') toast.info('Без изменений');
      else toast.success('Строка сохранена');
      for (const warning of result.warnings) toast.info(warning);
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidatePayoutQueries(queryClient);
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  const handleDelete = async (requestClose: () => void) => {
    const name = line.employee_name ?? line.full_name_1c;
    if (saving || !window.confirm(`Удалить ${name} из ведомости? Итог уменьшится на ${formatPaidAmount(Number(line.amount))}.`)) return;
    setSaving(true);
    setError(null);
    try {
      const result = await payroll1cPayoutsService.deleteLine(documentId, line.line_no, revision);
      await invalidatePayoutQueries(queryClient);
      toast.success('Сотрудник удалён из ведомости');
      for (const warning of result.warnings) toast.info(warning);
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidatePayoutQueries(queryClient);
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось удалить' });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title={`Строка ${line.line_no}: ${added ? line.employee_name ?? line.full_name_1c : line.full_name_1c}`}
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      raised
    >
      {requestClose => (
        <>
          {!added && (
            <label className={styles.field}>
              <span className={styles.label}>ФИО в 1С</span>
              <ClearableInput
                value={draft.fullName}
                onValueChange={value => set('fullName', value)}
                maxLength={PAYOUT_NAME_MAX}
                autoComplete="off"
                disabled={saving}
                aria-invalid={invalid('full_name_1c')}
                aria-describedby={describedBy}
                clearLabel="Очистить ФИО в 1С"
              />
            </label>
          )}

          <div className={styles.field} role="group" aria-labelledby={employeeLabelId}>
            <span id={employeeLabelId} className={styles.label}>Сотрудник ФОТ</span>
            <EmployeeSearchField<IPayoutLineEmployee>
              value={draft.employee}
              onChange={value => set('employee', value)}
              search={searchEmployees}
              isDisabled={isDisabled}
              note={employeeNote}
              disabled={saving}
              invalid={error?.field === 'employee'}
            />
          </div>

          <div className={styles.dates}>
            <div className={styles.field}>
              <span id={monthLabelId} className={styles.label}>Месяц</span>
              <MonthSelect
                value={draft.month}
                options={monthOptions}
                onChange={value => set('month', value)}
                disabled={saving}
                invalid={error?.field === 'month'}
                labelledBy={monthLabelId}
                describedBy={describedBy}
                className={styles.select}
              />
            </div>
            <label className={styles.field}>
              <span className={styles.label}>Сумма, ₽</span>
              <ClearableInput
                value={draft.amount}
                onValueChange={value => set('amount', value)}
                inputMode="decimal"
                autoComplete="off"
                disabled={saving}
                aria-invalid={invalid('amount')}
                aria-describedby={describedBy}
                clearLabel="Очистить сумму"
              />
            </label>
          </div>

          <label className={styles.field}>
            <span className={styles.label}>Основание</span>
            <ClearableInput
              value={draft.basis}
              onValueChange={value => set('basis', value)}
              maxLength={PAYOUT_BASIS_MAX}
              autoComplete="off"
              disabled={saving}
              aria-invalid={invalid('basis')}
              aria-describedby={describedBy}
              clearLabel="Очистить основание"
            />
          </label>

          {added && (
            <button
              type="button"
              className={`${styles.linkButton} ${journalStyles.deleteLink}`}
              onClick={() => { void handleDelete(requestClose); }}
              disabled={saving}
            >
              Удалить из ведомости
            </button>
          )}
        </>
      )}
    </RegistryFormModal>
  );
};
