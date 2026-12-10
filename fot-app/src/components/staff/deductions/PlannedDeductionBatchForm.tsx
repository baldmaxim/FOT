import { useId, useMemo, useRef, useState, type FC } from 'react';

import { useToast } from '../../../contexts/ToastContext';
import type { IStaffDeductionKind } from '../../../services/staffDeductionService';
import { formatDate, formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  parsePlannedDeductionBatch,
  plannedBatchLastMonth,
  plannedDeductionBatchRowErrors,
  type PlannedDeductionBatchField,
} from '../../../utils/payrollDocumentBatchForms';
import {
  amountAfterKindChange,
  deductionDefaultAmount,
  monthToAfterFromChange,
  plannedFromMonthOptions,
  plannedLastMonthPeriodError,
  plannedToMonthOptions,
} from '../../../utils/staffDeductionForm';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeMultiSearchField } from '../../ui/EmployeeMultiSearchField';
import { MonthSelect } from '../../ui/MonthSelect';
import { BatchEmployeeAmounts } from '../../ui/registry/BatchEmployeeAmounts';
import { RegistryBatchLayout } from '../../ui/registry/RegistryBatchLayout';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { useEmployeeBatchPicks } from '../../ui/registry/useEmployeeBatchPicks';
import { DeductionAttachmentFields } from './DeductionAttachmentFields';
import { DeductionKindFields } from './DeductionKindFields';
import type { IPlannedDeductionEditorApi, PlannedCandidate } from './PlannedDeductionForm';
import { useDeductionAttachments } from './useDeductionAttachments';

interface IPlannedDeductionBatchFormProps {
  kinds: readonly IStaffDeductionKind[];
  api: IPlannedDeductionEditorApi;
  /** Поверх другого окна («Справочник» «Зарплаты»). */
  raised?: boolean;
  onClose: () => void;
  /** Таблицы — обновить (сохранено или уже было сохранено). */
  onSaved: () => void;
}

const isNotEditable = (candidate: PlannedCandidate): boolean => candidate.can_edit === false;

const candidateNote = (candidate: PlannedCandidate): string | null => {
  if (candidate.can_edit === false) return 'Нет доступа';
  return candidate.dismissal_date ? `Уволен ${formatDate(candidate.dismissal_date)}` : null;
};

/**
 * «Плановое удержание» сразу нескольким сотрудникам (миграция 405) — кадры и «Справочник» «Зарплаты»: широкое окно, как
 * у «Разовой доплаты». Вид, подвид, «С месяца» / «По месяц» (пусто — бессрочно), «Последний месяц» (миграция 362),
 * комментарий и файлы — общие; сумма в месяц — у каждого своя (пусто — «Сумма всем»; выбор вида подставляет его сумму
 * по умолчанию). Сохраняется всё или ничего: пересечение того же вида, уволенный, нет доступа — причина в строке
 * сотрудника. Места и даты нарушения у плановых нет. ✎ готовой строки — PlannedDeductionForm.
 */
export const PlannedDeductionBatchForm: FC<IPlannedDeductionBatchFormProps> = ({
  kinds, api, raised, onClose, onSaved,
}) => {
  const errorId = useId();
  const lastMonthHintId = useId();
  const monthFromLabelId = useId();
  const monthToLabelId = useId();
  const toast = useToast();
  const operationId = useRef(crypto.randomUUID());
  const [currentMonth] = useState(() => moscowTodayIso().slice(0, 7));
  const [kindId, setKindId] = useState<number | null>(null);
  const [subkindId, setSubkindId] = useState<number | null>(null);
  const [commonAmount, setCommonAmount] = useState('');
  const [monthFrom, setMonthFrom] = useState(currentMonth);
  const [monthTo, setMonthTo] = useState('');
  const [lastMonth, setLastMonth] = useState(false);
  const [lastMonthAmount, setLastMonthAmount] = useState('');
  const attachments = useDeductionAttachments(undefined, api.fileUrl);
  const [error, setError] = useState<{ field: PlannedDeductionBatchField | null; message: string } | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const clearError = () => setError(null);
  const batch = useEmployeeBatchPicks(isNotEditable, clearError);
  const { picks, serverErrors } = batch;

  const fromOptions = useMemo(() => plannedFromMonthOptions(currentMonth), [currentMonth]);
  const toOptions = useMemo(() => plannedToMonthOptions(monthFrom, currentMonth), [monthFrom, currentMonth]);

  const lastMonthValue = plannedBatchLastMonth(lastMonth, lastMonthAmount);
  const rowErrors = useMemo(() => {
    const errors = plannedDeductionBatchRowErrors(picks, commonAmount, monthFrom, lastMonthValue, attempted);
    for (const [id, message] of serverErrors) errors.set(id, message);
    return errors;
  }, [picks, commonAmount, monthFrom, lastMonthValue, attempted, serverErrors]);

  const periodError = plannedLastMonthPeriodError(monthFrom, monthTo);
  // Та же ошибка после «Сохранить» уже видна внизу окна — подсказку под галочкой не дублируем.
  const lastMonthHint = lastMonth && periodError !== null && error?.field !== 'month_to' ? periodError : null;

  const describedBy = error ? errorId : undefined;
  const invalid = (field: PlannedDeductionBatchField): true | undefined => (error?.field === field ? true : undefined);

  /** Смена вида или подвида: «Сумму всем» по умолчанию подставляем, введённую руками — не трогаем. */
  const changeSelection = (nextKindId: number | null, nextSubkindId: number | null) => {
    const previousDefault = deductionDefaultAmount(kinds, kindId, subkindId);
    const nextDefault = deductionDefaultAmount(kinds, nextKindId, nextSubkindId);
    setCommonAmount(current => amountAfterKindChange(current, previousDefault, nextDefault));
    setKindId(nextKindId);
    setSubkindId(nextSubkindId);
    batch.clearServerErrors();
    clearError();
  };

  const changeMonthFrom = (value: string) => {
    setMonthFrom(value);
    setMonthTo(current => monthToAfterFromChange(current, value));
    batch.clearServerErrors();
    clearError();
  };

  const handleSubmit = async (requestClose: () => void) => {
    setError(null);
    const parsed = parsePlannedDeductionBatch({
      picks, commonAmount, kindId, subkindId, monthFrom, monthTo, lastMonth, lastMonthAmount,
      comment: attachments.comment,
    });
    if (!parsed.ok) {
      setAttempted(true);
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    try {
      const result = await api.addBatch(operationId.current, parsed.payload, attachments.newFiles);
      toast.success(`${result.replayed ? 'Уже сохранено' : 'Плановое удержание добавлено'}: ${result.count} сотр.`);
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
      title="Плановое удержание"
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      raised={raised}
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
              search={api.searchEmployees}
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
            <DeductionKindFields
              kinds={kinds}
              kindId={kindId}
              subkindId={subkindId}
              onChange={changeSelection}
              disabled={saving}
              kindInvalid={error?.field === 'kind'}
              describedBy={describedBy}
            />

            <label className={styles.field}>
              <span className={styles.label}>Сумма всем, ₽/мес</span>
              <ClearableInput
                value={commonAmount}
                onValueChange={value => { setCommonAmount(value); clearError(); }}
                inputMode="decimal"
                autoComplete="off"
                disabled={saving}
                aria-invalid={invalid('amount')}
                aria-describedby={describedBy}
                clearLabel="Очистить сумму всем"
              />
            </label>

            <div className={styles.dates}>
              <div className={styles.field}>
                <span id={monthFromLabelId} className={styles.label}>С месяца</span>
                <MonthSelect
                  className={styles.select}
                  value={monthFrom}
                  options={fromOptions}
                  onChange={changeMonthFrom}
                  disabled={saving}
                  invalid={error?.field === 'month_from'}
                  labelledBy={monthFromLabelId}
                />
              </div>
              <div className={styles.field}>
                <span id={monthToLabelId} className={styles.label}>По месяц</span>
                <MonthSelect
                  className={styles.select}
                  value={monthTo}
                  options={toOptions}
                  emptyLabel="Бессрочно"
                  onChange={value => { setMonthTo(value); batch.clearServerErrors(); clearError(); }}
                  disabled={saving}
                  invalid={error?.field === 'month_to'}
                  labelledBy={monthToLabelId}
                  describedBy={error?.field === 'month_to' ? errorId : undefined}
                />
              </div>
            </div>

            <div className={styles.field}>
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={lastMonth}
                  onChange={event => { setLastMonth(event.target.checked); clearError(); }}
                  disabled={saving}
                  aria-describedby={lastMonthHint ? lastMonthHintId : undefined}
                />
                <span>Последний месяц</span>
              </label>
              {lastMonthHint && <p id={lastMonthHintId} className={styles.hint}>{lastMonthHint}</p>}
            </div>
            {lastMonth && (
              <label className={styles.field}>
                <span className={styles.label}>
                  {periodError === null ? `Сумма за ${formatMonthLabel(monthTo)}, ₽` : 'Сумма за последний месяц, ₽'}
                </span>
                <ClearableInput
                  value={lastMonthAmount}
                  onValueChange={value => { setLastMonthAmount(value); clearError(); }}
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={saving}
                  aria-invalid={invalid('last_month_amount')}
                  aria-describedby={describedBy}
                  clearLabel="Очистить сумму в последнем месяце"
                />
                <span className={styles.hint}>Одна на всех выбранных.</span>
              </label>
            )}

            <DeductionAttachmentFields
              attachments={attachments}
              disabled={saving}
              commentInvalid={error?.field === 'comment'}
              describedBy={describedBy}
              onEdit={clearError}
              onError={message => setError({ field: null, message })}
            />
            {attachments.newFiles.length > 0 && picks.length > 1 && (
              <p className={styles.hint}>Файлы прикрепятся к удержанию каждого сотрудника.</p>
            )}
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
