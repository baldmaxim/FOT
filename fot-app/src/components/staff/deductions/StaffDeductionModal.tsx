import { useId, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ApiError } from '../../../api/client';
import type { DocumentFileUrl, IDocumentFileChanges } from '../../../services/documentFilesRequest';
import type { IPayrollBatchResult } from '../../../services/payrollBatchRequest';
import type {
  IDeductionViolationObject,
  IStaffDeduction,
  IStaffDeductionBatchPayload,
  IStaffDeductionKind,
  IStaffDeductionPayload,
} from '../../../services/staffDeductionService';
import { formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { rateAmountInputValue } from '../../../utils/payrollDictionary';
import { oneTimeMonthOptions } from '../../../utils/payrollRegistryForms';
import {
  amountAfterKindChange,
  deductionDefaultAmount,
  kindRequiresPlaceDate,
  monthForDismissed,
  parseStaffDeduction,
  withKeptKind,
  type StaffDeductionField,
} from '../../../utils/staffDeductionForm';
import { FilePreviewModal } from '../../documents/FilePreviewModal';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeSearchField, type IEmployeeSearchCandidate } from '../../ui/EmployeeSearchField';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { DeductionAttachmentFields } from './DeductionAttachmentFields';
import { DeductionKindFields } from './DeductionKindFields';
import { DeductionViolationFields } from './DeductionViolationFields';
import { useDeductionAttachments } from './useDeductionAttachments';

/**
 * Кандидат «Добавить сотрудника»; can_edit false — строка неактивна (нет права на сотрудника); dismissal_date — уволен
 * (кадры): месяц удержания не позже месяца увольнения.
 */
export type DeductionCandidate = IEmployeeSearchCandidate & { can_edit?: boolean; dismissal_date?: string | null };

/** Где правят удержание: кадры или «Зарплата» — те же записи, у каждого раздела свои поиск, права и охват. */
export interface IStaffDeductionEditorApi {
  searchEmployees: (term: string, signal: AbortSignal) => Promise<DeductionCandidate[]>;
  /** Файлы (миграция 403) — тем же запросом, удержание и файлы сохраняются вместе или никак. */
  add: (employeeId: number, payload: IStaffDeductionPayload, files: readonly File[]) => Promise<unknown>;
  /** Нескольким сразу (миграция 405, окно StaffDeductionBatchForm): всё или ничего. */
  addBatch: (
    operationId: string,
    payload: IStaffDeductionBatchPayload,
    files: readonly File[],
  ) => Promise<IPayrollBatchResult>;
  update: (deductionId: number, payload: IStaffDeductionPayload, files: IDocumentFileChanges) => Promise<unknown>;
  /** Ссылка на файл удержания — путь раздела. */
  fileUrl: DocumentFileUrl;
  /** Объекты для «Места» нарушения (миграция 383): ключ запроса раздела и загрузка — у каждого свой путь и право. */
  objects: {
    key: readonly unknown[];
    list: (signal: AbortSignal) => Promise<IDeductionViolationObject[]>;
  };
}

interface IStaffDeductionModalProps {
  /** Передано — правка этого удержания (сотрудник не меняется); нет — добавление. */
  deduction?: IStaffDeduction;
  /** Виды с подвидами — списки «Вид удержания» и «Подвид», суммы по умолчанию. */
  kinds: readonly IStaffDeductionKind[];
  api: IStaffDeductionEditorApi;
  /** Поверх другого окна («Справочник» «Зарплаты»). */
  raised?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

const isNotEditable = (candidate: DeductionCandidate): boolean => candidate.can_edit === false;

/** Список объектов меняется редко: держим 10 минут, окно открывают часто. */
const OBJECTS_STALE_MS = 10 * 60_000;

/**
 * «Добавить сотрудника» и ✎ удержания — во вкладке кадров «Удержания» и в «Справочнике» → «Удержания» «Зарплаты»:
 * сотрудник (поиск по ФИО), вид, подвид (список — если у вида есть подвиды; можно «Без подвида»), у вида «Нарушение
 * техники безопасности» — место, дата и уточнение нарушения (миграция 383), месяц удержания и сумма — выбор вида или
 * подвида подставляет сумму по умолчанию (подвида, иначе вида). Ошибка сервера — под полями, ввод не теряется.
 */
export const StaffDeductionModal: FC<IStaffDeductionModalProps> = ({ deduction, kinds, api, raised, onClose, onSaved }) => {
  const errorId = useId();
  const isEdit = deduction !== undefined;
  const [employee, setEmployee] = useState<DeductionCandidate | null>(null);
  const [kindId, setKindId] = useState<number | null>(deduction?.kind_id ?? null);
  const [subkindId, setSubkindId] = useState<number | null>(deduction?.subkind_id ?? null);
  const currentMonth = moscowTodayIso().slice(0, 7);
  const [month, setMonth] = useState(deduction?.month ?? currentMonth);
  const [amount, setAmount] = useState(rateAmountInputValue(deduction?.amount));
  const [objectId, setObjectId] = useState<string | null>(deduction?.violation_object_id ?? null);
  const [place, setPlace] = useState(deduction?.violation_place ?? '');
  const [violationDate, setViolationDate] = useState(deduction?.violation_date ?? '');
  const attachments = useDeductionAttachments(deduction, api.fileUrl);
  const [error, setError] = useState<{ field: StaffDeductionField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // Месяц правки мог уйти за пределы списка — оставляем его выбранным.
  const editMonth = deduction?.month ?? null;
  const monthOptions = useMemo(() => {
    const options = oneTimeMonthOptions(currentMonth);
    return editMonth && !options.includes(editMonth) ? [...options, editMonth] : options;
  }, [currentMonth, editMonth]);

  // Вид или подвид правки могли удалить из справочника — оставляем их в списках, сервер ответит понятной ошибкой.
  const kindOptions = useMemo(() => withKeptKind(kinds, deduction), [kinds, deduction]);

  // Место и дата нарушения — только у вида с признаком (миграция 383); список объектов грузится тогда же.
  const requiresPlaceDate = kindRequiresPlaceDate(kindOptions, kindId);
  const objectsQuery = useQuery({
    queryKey: api.objects.key,
    queryFn: ({ signal }) => api.objects.list(signal),
    enabled: requiresPlaceDate,
    staleTime: OBJECTS_STALE_MS,
  });
  // Объект правки могли убрать в архив — оставляем его в списке.
  const keptObjectId = deduction?.violation_object_id ?? null;
  const keptObjectName = deduction?.violation_object_name ?? null;
  const objectOptions = useMemo(() => {
    const list = objectsQuery.data;
    if (!list || keptObjectId === null || list.some(object => object.id === keptObjectId)) return list;
    return [...list, { id: keptObjectId, name: keptObjectName ?? 'Объект в архиве' }];
  }, [objectsQuery.data, keptObjectId, keptObjectName]);
  // Прежняя строка этого вида без места и даты правится, не заполняя их (как на сервере).
  const legacyEmptyAllowed = isEdit && deduction.kind_id === kindId
    && !deduction.violation_object_id && !deduction.violation_date;

  const clearError = () => setError(null);
  const invalid = (field: StaffDeductionField): true | undefined => (error?.field === field ? true : undefined);

  /** Смена вида или подвида: сумму по умолчанию подставляем, введённую руками — не трогаем. */
  const changeSelection = (nextKindId: number | null, nextSubkindId: number | null) => {
    const previousDefault = deductionDefaultAmount(kindOptions, kindId, subkindId);
    const nextDefault = deductionDefaultAmount(kindOptions, nextKindId, nextSubkindId);
    setAmount(current => amountAfterKindChange(current, previousDefault, nextDefault));
    setKindId(nextKindId);
    setSubkindId(nextSubkindId);
    clearError();
  };

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseStaffDeduction({
      selected: isEdit || employee !== null,
      kindId,
      subkindId,
      month,
      amount,
      violation: {
        requiresPlaceDate,
        objectId,
        place,
        date: violationDate,
        legacyEmptyAllowed,
        todayIso: moscowTodayIso(),
      },
      comment: attachments.comment,
    });
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (isEdit) await api.update(deduction.id, parsed.payload, attachments.changes);
      else await api.add(employee!.id, parsed.payload, attachments.newFiles);
      onSaved();
      requestClose();
    } catch (err) {
      // Снимаемый файл уже сняли в соседнем окне — таблицы перечитываются, ввод остаётся.
      if (err instanceof ApiError && err.code === 'FILES_STALE') onSaved();
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  const { preview, closePreview } = attachments.fileOpen;

  return (
    <>
      <RegistryFormModal
        title={isEdit ? 'Удержание' : 'Добавить сотрудника'}
        onClose={onClose}
        onSubmit={requestClose => { void handleSubmit(requestClose); }}
        saving={saving}
        error={error?.message ?? null}
        errorId={errorId}
        raised={raised}
        closeOnEscape={!preview}
      >
        <div className={styles.field}>
          <span className={styles.label}>Сотрудник</span>
          {isEdit ? (
            <div className={styles.fixed}>
              {/* Одним элементом: во flex-контейнере пробел перед «—» у отдельного span пропал бы. */}
              <span>
                {deduction.full_name}
                {deduction.department && <span className={styles.muted}> — {deduction.department}</span>}
              </span>
            </div>
          ) : (
            <EmployeeSearchField
              value={employee}
              onChange={value => {
                setEmployee(value);
                if (value) setMonth(current => monthForDismissed(current, value.dismissal_date));
                clearError();
              }}
              search={api.searchEmployees}
              isDisabled={isNotEditable}
              disabled={saving}
              invalid={error?.field === 'employee'}
            />
          )}
        </div>

        <DeductionKindFields
          kinds={kindOptions}
          kindId={kindId}
          subkindId={subkindId}
          onChange={changeSelection}
          disabled={saving}
          kindInvalid={error?.field === 'kind'}
          describedBy={error ? errorId : undefined}
        />

        {requiresPlaceDate && (
          <DeductionViolationFields
            objects={objectOptions}
            objectsError={objectsQuery.isError}
            objectId={objectId}
            place={place}
            date={violationDate}
            onObjectChange={value => { setObjectId(value); clearError(); }}
            onPlaceChange={value => { setPlace(value); clearError(); }}
            onDateChange={value => { setViolationDate(value); clearError(); }}
            disabled={saving}
            invalidField={error?.field ?? null}
            describedBy={error ? errorId : undefined}
          />
        )}

        <div className={styles.dates}>
          <label className={styles.field}>
            <span className={styles.label}>Месяц</span>
            <select
              className={styles.select}
              value={month}
              onChange={event => { setMonth(event.target.value); clearError(); }}
              disabled={saving}
              aria-invalid={invalid('month')}
            >
              {monthOptions.map(option => (
                <option key={option} value={option}>{formatMonthLabel(option)}</option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Сумма, ₽</span>
            <ClearableInput
              value={amount}
              onValueChange={value => { setAmount(value); clearError(); }}
              inputMode="decimal"
              autoComplete="off"
              disabled={saving}
              aria-invalid={invalid('amount')}
              aria-describedby={error ? errorId : undefined}
              clearLabel="Очистить сумму"
            />
          </label>
        </div>

        <DeductionAttachmentFields
          attachments={attachments}
          disabled={saving}
          commentInvalid={error?.field === 'comment'}
          describedBy={error ? errorId : undefined}
          onEdit={clearError}
          onError={message => setError({ field: null, message })}
        />
      </RegistryFormModal>

      {/* Соседом формы, не внутри: кнопки просмотра не должны отправлять форму удержания. */}
      {preview && (
        <FilePreviewModal
          fileName={preview.fileName}
          mimeType={preview.mimeType}
          urlLoader={preview.urlLoader}
          onClose={closePreview}
        />
      )}
    </>
  );
};
