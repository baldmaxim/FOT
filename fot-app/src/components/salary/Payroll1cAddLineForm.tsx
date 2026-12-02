import { useCallback, useId, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { payroll1cPayoutsService, type IPayoutEmployeeOption } from '../../services/payroll1cPayoutsService';
import { invalidatePayoutQueries } from '../../utils/payroll1cEdit';
import { EmployeeSearchField } from '../ui/EmployeeSearchField';
import { RegistryFormModal } from '../ui/registry/RegistryFormModal';
import styles from '../ui/registry/RegistryFormModal.module.css';

interface IPayroll1cAddLineFormProps {
  documentId: number;
  /** Ревизия ведомости, которую видит пользователь. */
  revision: number;
  /** Период ведомости (YYYY-MM): в нём проверяется, не у подрядчика ли сотрудник. */
  docPeriod: string;
  /** Сотрудники, у которых уже есть строка в ведомости: их сумму правят в их строке. */
  takenEmployeeIds: ReadonlySet<number>;
  onClose: () => void;
}

/**
 * «Ведомости 1С» → ведомость → «Добавить» (миграция 389): сотрудник ФОТ, которого в ведомости нет, встаёт последней
 * строкой с суммой 0,00 — сумму ему вносят ✎, у другого сотрудника её вычитают тоже ✎, итог остаётся прежним.
 */
export const Payroll1cAddLineForm: FC<IPayroll1cAddLineFormProps> = ({ documentId, revision, docPeriod, takenEmployeeIds, onClose }) => {
  const errorId = useId();
  const employeeLabelId = useId();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [employee, setEmployee] = useState<IPayoutEmployeeOption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const searchEmployees = useCallback(
    (term: string, signal: AbortSignal) => payroll1cPayoutsService.searchEmployees(term, docPeriod, signal),
    [docPeriod],
  );
  const isDisabled = useCallback(
    (option: IPayoutEmployeeOption) => !option.eligible || takenEmployeeIds.has(option.id),
    [takenEmployeeIds],
  );
  const note = useCallback((option: IPayoutEmployeeOption): string | null => {
    if (takenEmployeeIds.has(option.id)) return 'Уже в ведомости';
    if (!option.eligible) return 'В этом месяце — у подрядчика';
    return option.dismissed ? 'Уволен' : null;
  }, [takenEmployeeIds]);

  const handleSubmit = async (requestClose: () => void) => {
    if (!employee) {
      setError('Выберите сотрудника');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await payroll1cPayoutsService.addLine(documentId, revision, employee.id);
      await invalidatePayoutQueries(queryClient);
      toast.success('Сотрудник добавлен');
      for (const warning of result.warnings) toast.info(warning);
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidatePayoutQueries(queryClient);
      setError(err instanceof ApiError && err.message ? err.message : 'Не удалось добавить');
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title="Добавить сотрудника"
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error}
      errorId={errorId}
      submitLabel="Добавить"
      raised
    >
      <div className={styles.field} role="group" aria-labelledby={employeeLabelId} aria-describedby={error ? errorId : undefined}>
        <span id={employeeLabelId} className={styles.label}>Сотрудник ФОТ</span>
        <EmployeeSearchField<IPayoutEmployeeOption>
          value={employee}
          onChange={value => {
            setEmployee(value);
            setError(null);
          }}
          search={searchEmployees}
          isDisabled={isDisabled}
          note={note}
          disabled={saving}
          invalid={error !== null}
        />
      </div>
    </RegistryFormModal>
  );
};
