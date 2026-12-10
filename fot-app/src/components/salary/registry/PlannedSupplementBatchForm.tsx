import { useId, useMemo, useRef, useState, type FC } from 'react';

import { useToast } from '../../../contexts/ToastContext';
import {
  payrollRegistryService,
  type IPayrollRegistryCandidate,
  type IPayrollSupplementRow,
} from '../../../services/payrollRegistryService';
import { copyInitialPicks } from '../../../utils/documentCopy';
import { batchRowErrors } from '../../../utils/employeeBatch';
import {
  parsePlannedSupplementBatch,
  type PlannedSupplementBatchField,
} from '../../../utils/payrollDocumentBatchForms';
import { rateAmountInputValue } from '../../../utils/payrollDictionary';
import { PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH } from '../../../utils/plannedSupplementComment';
import { ClearableInput } from '../../ui/ClearableInput';
import { DateInput } from '../../ui/DateInput';
import { EmployeeMultiSearchField } from '../../ui/EmployeeMultiSearchField';
import { BatchEmployeeAmounts } from '../../ui/registry/BatchEmployeeAmounts';
import { RegistryBatchLayout } from '../../ui/registry/RegistryBatchLayout';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { useEmployeeBatchPicks } from '../../ui/registry/useEmployeeBatchPicks';

interface IPlannedSupplementBatchFormProps {
  /**
   * «Копировать» (этап 4): плановая, с которой окно заполнено, — её сотрудник выбран, «Сумма всем» — её сумма в месяц,
   * даты и комментарий — её. Файлов у плановой нет.
   */
  source?: IPayrollSupplementRow;
  onClose: () => void;
  /** Таблицу — обновить (сохранено или уже было сохранено). */
  onSaved: () => void;
}

const isNotEditable = (candidate: IPayrollRegistryCandidate): boolean => !candidate.can_edit;
const candidateNote = (candidate: IPayrollRegistryCandidate): string | null => (candidate.can_edit ? null : 'Нет доступа');

/**
 * «Плановая доплата» сразу нескольким сотрудникам (миграция 405): широкое окно, как у «Разовой доплаты». «Дата начала»,
 * «Дата окончания» (пусто — бессрочно) и комментарий — общие, сумма ₽/мес — у каждого своя (пусто — «Сумма всем»). Каждому
 * — обычная плановая доплата журнала 369 (рядом с прежними; такая же уже есть — причина в строке, не записан никто).
 * Права — прежние: работающие «штата зарплаты» с правом правки. ✎ готовой — SupplementForm.
 */
export const PlannedSupplementBatchForm: FC<IPlannedSupplementBatchFormProps> = ({ source, onClose, onSaved }) => {
  const errorId = useId();
  const toast = useToast();
  const operationId = useRef(crypto.randomUUID());
  const [commonAmount, setCommonAmount] = useState(source ? rateAmountInputValue(source.amount) : '');
  const [dateFrom, setDateFrom] = useState(source?.date_from ?? '');
  const [dateTo, setDateTo] = useState(source?.date_to ?? '');
  const [comment, setComment] = useState(source?.comment ?? '');
  const [error, setError] = useState<{ field: PlannedSupplementBatchField | null; message: string } | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const clearError = () => setError(null);
  const [initialPicks] = useState(() => copyInitialPicks(source, { has_terms: true, can_edit: true }));
  const batch = useEmployeeBatchPicks<IPayrollRegistryCandidate>(isNotEditable, clearError, initialPicks);
  const { picks, serverErrors } = batch;

  const rowErrors = useMemo(() => {
    const errors = batchRowErrors(picks, commonAmount, undefined, attempted);
    for (const [id, message] of serverErrors) errors.set(id, message);
    return errors;
  }, [picks, commonAmount, attempted, serverErrors]);

  const describedBy = error ? errorId : undefined;
  const dateClass = (field: PlannedSupplementBatchField): string =>
    (error?.field === field ? `${styles.dateInput} ${styles.dateInvalid}` : styles.dateInput);

  const handleSubmit = async (requestClose: () => void) => {
    setError(null);
    const parsed = parsePlannedSupplementBatch({ picks, commonAmount, dateFrom, dateTo, comment });
    if (!parsed.ok) {
      setAttempted(true);
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    try {
      const result = await payrollRegistryService.addPlannedBatch(operationId.current, parsed.payload);
      toast.success(`${result.replayed ? 'Уже сохранено' : 'Плановая доплата добавлена'}: ${result.count} сотр.`);
      onSaved();
      requestClose();
    } catch (err) {
      const failure = batch.applySaveError(err);
      if (failure.reused) onSaved();
      setError({ field: failure.rows ? 'items' : null, message: failure.message });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title={source ? 'Копия плановой доплаты' : 'Плановая доплата'}
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      raised
      wide
    >
      <RegistryBatchLayout
        search={(
          <>
            <span className={styles.label}>Сотрудники</span>
            <p className={styles.hint}>Нажмите ФИО — добавить или убрать. Пустая сумма в строке — «Сумма всем».</p>
            <EmployeeMultiSearchField
              selectedIds={batch.selectedIds}
              onToggle={batch.toggle}
              search={payrollRegistryService.searchEmployees}
              isDisabled={isNotEditable}
              note={candidateNote}
              canAdd={batch.canAdd}
              disabled={saving}
              invalid={error?.field === 'employee'}
              describedBy={describedBy}
            />
          </>
        )}
        fields={(
          <>
            <label className={styles.field}>
              <span className={styles.label}>Сумма всем, ₽/мес</span>
              <ClearableInput
                value={commonAmount}
                onValueChange={value => { setCommonAmount(value); clearError(); }}
                inputMode="decimal"
                autoComplete="off"
                disabled={saving}
                aria-invalid={error?.field === 'amount' || undefined}
                aria-describedby={describedBy}
                clearLabel="Очистить сумму всем"
              />
            </label>

            {/* Не <label>: внутри поля даты — кнопка календаря, клик по подписи открыл бы её. */}
            <div className={styles.dates}>
              <div className={styles.field}>
                <span className={styles.label}>Дата начала</span>
                <DateInput
                  value={dateFrom}
                  onChange={value => { setDateFrom(value); batch.clearServerErrors(); clearError(); }}
                  className={dateClass('date_from')}
                  disabled={saving}
                />
              </div>
              <div className={styles.field}>
                <span className={styles.label}>Дата окончания</span>
                <DateInput
                  value={dateTo}
                  onChange={value => { setDateTo(value); batch.clearServerErrors(); clearError(); }}
                  className={dateClass('date_to')}
                  disabled={saving}
                />
              </div>
            </div>

            <label className={styles.field}>
              <span className={styles.label}>Комментарий</span>
              <ClearableInput
                value={comment}
                onValueChange={value => { setComment(value); batch.clearServerErrors(); clearError(); }}
                maxLength={PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH}
                autoComplete="off"
                disabled={saving}
                aria-invalid={error?.field === 'comment' || undefined}
                aria-describedby={describedBy}
                clearLabel="Очистить комментарий"
              />
            </label>
          </>
        )}
        picked={(
          <BatchEmployeeAmounts
            picks={picks}
            commonAmount={commonAmount}
            errors={rowErrors}
            onAmountChange={batch.changeAmount}
            onRemove={batch.remove}
            disabled={saving}
            perMonth
          />
        )}
      />
    </RegistryFormModal>
  );
};
