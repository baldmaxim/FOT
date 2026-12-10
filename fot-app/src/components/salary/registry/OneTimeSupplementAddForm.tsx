import { useId, useMemo, useRef, useState, type FC } from 'react';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import {
  payrollRegistryService,
  type IOneTimeCandidate,
  type IPayrollSupplementFile,
  type IPayrollSupplementRow,
} from '../../../services/payrollRegistryService';
import { copyInitialPicks, documentCopyFields, withKeptMonth } from '../../../utils/documentCopy';
import { formatDate, formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  firedMonthError,
  oneTimeBatchRowErrors,
  parseOneTimeBatch,
  type OneTimeBatchField,
} from '../../../utils/oneTimeSupplementBatch';
import { rateAmountInputValue } from '../../../utils/payrollDictionary';
import { oneTimeMonthOptions, reasonAfterDelete, reasonAfterRename } from '../../../utils/payrollRegistryForms';
import { supplementFilesError } from '../../../utils/payrollSupplementFiles';
import { PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH } from '../../../utils/plannedSupplementComment';
import { FilePreviewModal } from '../../documents/FilePreviewModal';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeMultiSearchField } from '../../ui/EmployeeMultiSearchField';
import { BatchEmployeeAmounts } from '../../ui/registry/BatchEmployeeAmounts';
import { RegistryBatchLayout } from '../../ui/registry/RegistryBatchLayout';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { useEmployeeBatchPicks } from '../../ui/registry/useEmployeeBatchPicks';
import { SupplementFilesField } from './SupplementFilesField';
import { SupplementReasonField } from './SupplementReasonField';
import { SupplementReasonsModal } from './SupplementReasonsModal';
import { useSupplementFileOpen } from './useSupplementFileOpen';

interface IOneTimeSupplementAddFormProps {
  /**
   * «Копировать» (этап 4): разовая, с которой окно заполнено, — её сотрудник выбран, «Сумма всем» — её сумма, месяц,
   * основание, комментарий и файлы — её (каждой новой доплате — своя копия файла, ✕ — не переносить).
   */
  source?: IPayrollSupplementRow;
  onClose: () => void;
  /** Таблицу — обновить (сохранено или уже было сохранено). */
  onSaved: () => void;
}

/** Уволенный без месяцев, за которые можно внести доплату, и сотрудник без права правки — не выбираются. */
const isUnavailable = (candidate: IOneTimeCandidate): boolean =>
  !candidate.can_edit || (candidate.employment_status === 'fired' && (candidate.allowed_months ?? []).length === 0);

const candidateNote = (candidate: IOneTimeCandidate): string | null => {
  if (!candidate.can_edit) return 'Нет доступа';
  if (candidate.employment_status !== 'fired') return null;
  const dismissed = `Уволен ${formatDate(candidate.dismissal_date)}`;
  return (candidate.allowed_months ?? []).length === 0 ? `${dismissed} — доплату не внести` : dismissed;
};

/** id сотрудников из ответа сервера (403 — нет доступа, 400 — месяц уволенного). */
const errorEmployeeIds = (err: ApiError): number[] => {
  const ids = err.details?.employee_ids;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === 'number') : [];
};

/**
 * «Разовая доплата» (миграция 396): одна доплата сразу нескольким сотрудникам, работающим и уволенным. Сумма у каждого
 * своя — пустое поле строки берёт «Сумму всем»; месяц, основание, комментарий и файлы общие (у каждой доплаты — своя
 * копия файлов). Сохраняется всё или ничего. operation_id — один на открытие окна: двойной клик или повтор после
 * обрыва связи не задвоят доплату, сервер ответит уже сохранённым. Уволенному — месяц не позже месяца увольнения, когда
 * он числится работающим (как «Свод»). ✎ готовой доплаты — по одному сотруднику (SupplementForm). Окно широкое, как
 * все окна «на нескольких» (RegistryBatchLayout): выбранные — справа.
 */
export const OneTimeSupplementAddForm: FC<IOneTimeSupplementAddFormProps> = ({ source, onClose, onSaved }) => {
  const errorId = useId();
  const toast = useToast();
  const operationId = useRef(crypto.randomUUID());
  const currentMonth = moscowTodayIso().slice(0, 7);
  const sourceMonth = source?.month ?? null;
  const monthOptions = useMemo(
    () => withKeptMonth(oneTimeMonthOptions(currentMonth), sourceMonth),
    [currentMonth, sourceMonth],
  );
  const [commonAmount, setCommonAmount] = useState(source ? rateAmountInputValue(source.amount) : '');
  const [month, setMonth] = useState(sourceMonth ?? currentMonth);
  const [reason, setReason] = useState(source?.reason ?? '');
  const [reasonsOpen, setReasonsOpen] = useState(false);
  const [comment, setComment] = useState(source?.comment ?? '');
  const [files, setFiles] = useState<File[]>([]);
  // Файлы копируемой доплаты: переносятся копией объекта каждой новой; ✕ — не переносить.
  const [keptFiles, setKeptFiles] = useState<readonly IPayrollSupplementFile[]>(source?.files ?? []);
  const fileOpen = useSupplementFileOpen();
  const [error, setError] = useState<{ field: OneTimeBatchField | null; message: string } | null>(null);
  // После первой попытки сохранить строки показывают и «Укажите сумму»; месяц уволенного — сразу.
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const clearError = () => setError(null);
  // Ответ сервера по строкам (нет доступа, месяц уволенного) — до правки строки или месяца.
  // Сотрудник строки: месяцы уволенного не известны (allowed_months null) — их проверит сервер.
  const [initialPicks] = useState(() => copyInitialPicks(source, {
    employment_status: source?.employment_status ?? 'active',
    dismissal_date: source?.dismissal_date ?? null,
    can_edit: true,
    allowed_months: null,
  }));
  const batch = useEmployeeBatchPicks<IOneTimeCandidate>(isUnavailable, clearError, initialPicks);
  const { picks, serverErrors } = batch;

  const rowErrors = useMemo(() => {
    const errors = new Map<number, string>();
    if (attempted) {
      for (const [id, message] of oneTimeBatchRowErrors(picks, commonAmount, month)) errors.set(id, message);
    } else {
      for (const pick of picks) {
        const message = firedMonthError(pick.candidate, month);
        if (message) errors.set(pick.candidate.id, message);
      }
    }
    for (const [id, message] of serverErrors) errors.set(id, message);
    return errors;
  }, [attempted, picks, commonAmount, month, serverErrors]);

  const pickFiles = (picked: File[]) => {
    const message = supplementFilesError(picked, keptFiles.length, files);
    if (message) {
      setError({ field: null, message });
      return;
    }
    clearError();
    setFiles(current => [...current, ...picked]);
  };

  const handleSubmit = async (requestClose: () => void) => {
    setError(null);
    const parsed = parseOneTimeBatch({ picks, commonAmount, month, reason, comment });
    if (!parsed.ok) {
      setAttempted(true);
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    try {
      const result = await payrollRegistryService.addOneTimeBatch(
        operationId.current,
        { ...parsed.payload, ...documentCopyFields(source?.id ?? null, keptFiles) },
        files,
      );
      toast.success(`Разовая доплата добавлена: ${result.created.length} сотр.`);
      onSaved();
      requestClose();
    } catch (err) {
      const apiError = err instanceof ApiError ? err : null;
      const ids = apiError ? errorEmployeeIds(apiError) : [];
      if (ids.length > 0) {
        const rowMessage = apiError?.code === 'SUPPLEMENT_NO_ACCESS' ? 'Нет доступа к сотруднику' : apiError?.message ?? '';
        batch.setServerErrors(new Map(ids.map(id => [id, rowMessage])));
      }
      // Доплата этого окна уже сохранена (повтор с другими данными): таблицу — обновить.
      if (apiError?.code === 'SUPPLEMENT_OPERATION_REUSED') onSaved();
      setError({
        field: ids.length > 0 ? 'items' : null,
        message: apiError?.message || 'Не удалось сохранить',
      });
      setSaving(false);
    }
  };

  const describedBy = error ? errorId : undefined;

  return (
    <>
      <RegistryFormModal
        title={source ? 'Копия разовой доплаты' : 'Разовая доплата'}
        onClose={onClose}
        onSubmit={requestClose => { void handleSubmit(requestClose); }}
        saving={saving}
        error={error?.message ?? null}
        errorId={errorId}
        raised
        wide
        closeOnEscape={!reasonsOpen && !fileOpen.preview}
      >
        <RegistryBatchLayout
          search={(
            <>
              <span className={styles.label}>Сотрудники</span>
              <p className={styles.hint}>
                Нажмите ФИО — добавить или убрать. Пустая сумма в строке — «Сумма всем».
              </p>
              <EmployeeMultiSearchField
                selectedIds={batch.selectedIds}
                onToggle={batch.toggle}
                search={payrollRegistryService.searchOneTimeCandidates}
                isDisabled={isUnavailable}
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
              <div className={styles.dates}>
                <label className={styles.field}>
                  <span className={styles.label}>Сумма всем, ₽</span>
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
                <label className={styles.field}>
                  <span className={styles.label}>Месяц</span>
                  <select
                    className={styles.select}
                    value={month}
                    onChange={event => { setMonth(event.target.value); batch.clearServerErrors(); clearError(); }}
                    disabled={saving}
                    aria-invalid={error?.field === 'month' || undefined}
                  >
                    {monthOptions.map(option => (
                      <option key={option} value={option}>{formatMonthLabel(option)}</option>
                    ))}
                  </select>
                </label>
              </div>

              <SupplementReasonField
                value={reason}
                onChange={value => { setReason(value); clearError(); }}
                onOpenList={() => setReasonsOpen(true)}
                disabled={saving}
                invalid={error?.field === 'reason'}
                describedBy={describedBy}
              />

              <label className={styles.field}>
                <span className={styles.label}>Комментарий</span>
                <ClearableInput
                  value={comment}
                  onValueChange={value => { setComment(value); clearError(); }}
                  maxLength={PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH}
                  autoComplete="off"
                  disabled={saving}
                  aria-invalid={error?.field === 'comment' || undefined}
                  aria-describedby={describedBy}
                  clearLabel="Очистить комментарий"
                />
              </label>

              <SupplementFilesField
                kept={keptFiles}
                staged={files}
                onPick={pickFiles}
                onRemoveKept={fileId => { setKeptFiles(current => current.filter(file => file.id !== fileId)); clearError(); }}
                onRemoveStaged={index => { setFiles(current => current.filter((_, i) => i !== index)); clearError(); }}
                onOpenKept={file => { if (source?.id != null) fileOpen.open(source.id, file); }}
                disabled={saving}
              />
              {files.length + keptFiles.length > 0 && picks.length > 1 && (
                <p className={styles.hint}>Файлы прикрепятся к доплате каждого сотрудника.</p>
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

      {/* Соседом формы, не внутри: submit полей списка не должен всплыть в «Сохранить» доплаты. */}
      {reasonsOpen && (
        <SupplementReasonsModal
          onClose={() => setReasonsOpen(false)}
          onRenamed={(from, to) => setReason(current => reasonAfterRename(current, from, to))}
          onDeleted={name => setReason(current => reasonAfterDelete(current, name, null))}
        />
      )}
      {fileOpen.preview && (
        <FilePreviewModal
          fileName={fileOpen.preview.fileName}
          mimeType={fileOpen.preview.mimeType}
          urlLoader={fileOpen.preview.urlLoader}
          onClose={fileOpen.closePreview}
        />
      )}
    </>
  );
};
