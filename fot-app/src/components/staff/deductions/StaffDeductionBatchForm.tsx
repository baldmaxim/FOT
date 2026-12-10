import { useId, useMemo, useRef, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { useToast } from '../../../contexts/ToastContext';
import type { IStaffDeductionKind } from '../../../services/staffDeductionService';
import { formatDate, formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  parseStaffDeductionBatch,
  staffDeductionBatchRowErrors,
  type StaffDeductionBatchField,
} from '../../../utils/payrollDocumentBatchForms';
import { oneTimeMonthOptions } from '../../../utils/payrollRegistryForms';
import { amountAfterKindChange, deductionDefaultAmount, kindRequiresPlaceDate } from '../../../utils/staffDeductionForm';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeMultiSearchField } from '../../ui/EmployeeMultiSearchField';
import { BatchEmployeeAmounts } from '../../ui/registry/BatchEmployeeAmounts';
import { RegistryBatchLayout } from '../../ui/registry/RegistryBatchLayout';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { useEmployeeBatchPicks } from '../../ui/registry/useEmployeeBatchPicks';
import { DeductionAttachmentFields } from './DeductionAttachmentFields';
import { DeductionKindFields } from './DeductionKindFields';
import { DeductionViolationFields } from './DeductionViolationFields';
import type { DeductionCandidate, IStaffDeductionEditorApi } from './StaffDeductionModal';
import { useDeductionAttachments } from './useDeductionAttachments';

interface IStaffDeductionBatchFormProps {
  kinds: readonly IStaffDeductionKind[];
  api: IStaffDeductionEditorApi;
  /** Поверх другого окна («Справочник» «Зарплаты»). */
  raised?: boolean;
  onClose: () => void;
  /** Таблицы — обновить (сохранено или уже было сохранено). */
  onSaved: () => void;
}

/** Список объектов меняется редко: держим 10 минут, окно открывают часто. */
const OBJECTS_STALE_MS = 10 * 60_000;

const isNotEditable = (candidate: DeductionCandidate): boolean => candidate.can_edit === false;

const candidateNote = (candidate: DeductionCandidate): string | null => {
  if (candidate.can_edit === false) return 'Нет доступа';
  return candidate.dismissal_date ? `Уволен ${formatDate(candidate.dismissal_date)}` : null;
};

/**
 * «Удержание» сразу нескольким сотрудникам (миграция 405) — кадры и «Справочник» «Зарплаты»: широкое окно, как у
 * «Разовой доплаты». Вид, подвид, место и дата нарушения (у вида с признаком), месяц, комментарий и файлы — общие (файлы
 * — один объект на всех), сумма — у каждого своя (пусто — «Сумма всем»; выбор вида подставляет его сумму по умолчанию).
 * Сохраняется всё или ничего: кому нельзя (до приёма, после увольнения, месяц из 1С, нет доступа) — причина в его
 * строке. operation_id — один на открытие окна: двойной клик и повтор после обрыва связи не задваивают. Права и
 * проверки — те же, что у удержания по одному; ✎ готовой строки — StaffDeductionModal.
 */
export const StaffDeductionBatchForm: FC<IStaffDeductionBatchFormProps> = ({ kinds, api, raised, onClose, onSaved }) => {
  const errorId = useId();
  const toast = useToast();
  const operationId = useRef(crypto.randomUUID());
  const currentMonth = moscowTodayIso().slice(0, 7);
  const monthOptions = useMemo(() => oneTimeMonthOptions(currentMonth), [currentMonth]);
  const [kindId, setKindId] = useState<number | null>(null);
  const [subkindId, setSubkindId] = useState<number | null>(null);
  const [month, setMonth] = useState(currentMonth);
  const [commonAmount, setCommonAmount] = useState('');
  const [objectId, setObjectId] = useState<string | null>(null);
  const [place, setPlace] = useState('');
  const [violationDate, setViolationDate] = useState('');
  const attachments = useDeductionAttachments(undefined, api.fileUrl);
  const [error, setError] = useState<{ field: StaffDeductionBatchField | null; message: string } | null>(null);
  // После первой попытки сохранить строки показывают и «Укажите сумму»; месяц уволенного — сразу.
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const clearError = () => setError(null);
  const batch = useEmployeeBatchPicks(isNotEditable, clearError);
  const { picks, serverErrors } = batch;

  const rowErrors = useMemo(() => {
    const errors = staffDeductionBatchRowErrors(picks, commonAmount, month, attempted);
    for (const [id, message] of serverErrors) errors.set(id, message);
    return errors;
  }, [picks, commonAmount, month, attempted, serverErrors]);

  // Место и дата нарушения — только у вида с признаком (миграция 383); список объектов грузится тогда же.
  const requiresPlaceDate = kindRequiresPlaceDate(kinds, kindId);
  const objectsQuery = useQuery({
    queryKey: api.objects.key,
    queryFn: ({ signal }) => api.objects.list(signal),
    enabled: requiresPlaceDate,
    staleTime: OBJECTS_STALE_MS,
  });

  const describedBy = error ? errorId : undefined;
  const invalid = (field: StaffDeductionBatchField): true | undefined => (error?.field === field ? true : undefined);

  /** Смена вида или подвида: «Сумму всем» по умолчанию подставляем, введённую руками — не трогаем. */
  const changeSelection = (nextKindId: number | null, nextSubkindId: number | null) => {
    const previousDefault = deductionDefaultAmount(kinds, kindId, subkindId);
    const nextDefault = deductionDefaultAmount(kinds, nextKindId, nextSubkindId);
    setCommonAmount(current => amountAfterKindChange(current, previousDefault, nextDefault));
    setKindId(nextKindId);
    setSubkindId(nextSubkindId);
    clearError();
  };

  const handleSubmit = async (requestClose: () => void) => {
    setError(null);
    const parsed = parseStaffDeductionBatch({
      picks,
      commonAmount,
      kindId,
      subkindId,
      month,
      violation: {
        requiresPlaceDate,
        objectId,
        place,
        date: violationDate,
        legacyEmptyAllowed: false,
        todayIso: moscowTodayIso(),
      },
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
      toast.success(`${result.replayed ? 'Уже сохранено' : 'Удержание добавлено'}: ${result.count} сотр.`);
      onSaved();
      requestClose();
    } catch (err) {
      const failure = batch.applySaveError(err);
      // Удержание этого окна уже сохранено (повтор с другими данными): таблицы — обновить.
      if (failure.reused) onSaved();
      setError({ field: failure.rows ? 'items' : null, message: failure.message });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title="Удержание"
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

            {requiresPlaceDate && (
              <DeductionViolationFields
                objects={objectsQuery.data}
                objectsError={objectsQuery.isError}
                objectId={objectId}
                place={place}
                date={violationDate}
                onObjectChange={value => { setObjectId(value); clearError(); }}
                onPlaceChange={value => { setPlace(value); clearError(); }}
                onDateChange={value => { setViolationDate(value); clearError(); }}
                disabled={saving}
                invalidField={error?.field === 'items' ? null : error?.field ?? null}
                describedBy={describedBy}
              />
            )}

            <div className={styles.dates}>
              <label className={styles.field}>
                <span className={styles.label}>Сумма всем, ₽</span>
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
              <label className={styles.field}>
                <span className={styles.label}>Месяц</span>
                <select
                  className={styles.select}
                  value={month}
                  onChange={event => { setMonth(event.target.value); batch.clearServerErrors(); clearError(); }}
                  disabled={saving}
                  aria-invalid={invalid('month')}
                >
                  {monthOptions.map(option => (
                    <option key={option} value={option}>{formatMonthLabel(option)}</option>
                  ))}
                </select>
              </label>
            </div>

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
          />
        )}
      />
    </RegistryFormModal>
  );
};
