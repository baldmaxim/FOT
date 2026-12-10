import { useId, useMemo, useState, type FC } from 'react';

import { ApiError } from '../../../api/client';
import type { DocumentFileUrl, IDocumentFileChanges } from '../../../services/documentFilesRequest';
import type { IPayrollBatchResult } from '../../../services/payrollBatchRequest';
import type {
  IPlannedDeduction,
  IPlannedDeductionBatchPayload,
  IPlannedDeductionPayload,
  IStaffDeductionKind,
} from '../../../services/staffDeductionService';
import { formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { rateAmountInputValue } from '../../../utils/payrollDictionary';
import {
  amountAfterKindChange,
  deductionDefaultAmount,
  monthForDismissed,
  monthToAfterFromChange,
  parsePlannedDeduction,
  plannedFromMonthOptions,
  plannedLastMonthPeriodError,
  plannedToMonthOptions,
  withKeptKind,
  type PlannedDeductionField,
} from '../../../utils/staffDeductionForm';
import { FilePreviewModal } from '../../documents/FilePreviewModal';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeSearchField, type IEmployeeSearchCandidate } from '../../ui/EmployeeSearchField';
import { MonthSelect } from '../../ui/MonthSelect';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { DeductionAttachmentFields } from './DeductionAttachmentFields';
import { DeductionKindFields } from './DeductionKindFields';
import { useDeductionAttachments } from './useDeductionAttachments';

/** Кандидат «Добавить сотрудника»: can_edit false — неактивен; dismissal_date — уволен (начало не позже увольнения). */
export type PlannedCandidate = IEmployeeSearchCandidate & { can_edit?: boolean; dismissal_date?: string | null };

/** Где правят плановое: кадры или «Зарплата» — те же записи, у разделов свои поиск, права и охват. */
export interface IPlannedDeductionEditorApi {
  searchEmployees: (term: string, signal: AbortSignal) => Promise<PlannedCandidate[]>;
  /** Файлы (миграция 403) — тем же запросом, удержание и файлы сохраняются вместе или никак. */
  add: (employeeId: number, payload: IPlannedDeductionPayload, files: readonly File[]) => Promise<unknown>;
  /** Нескольким сразу (миграция 405, окно PlannedDeductionBatchForm): всё или ничего. */
  addBatch: (
    operationId: string,
    payload: IPlannedDeductionBatchPayload,
    files: readonly File[],
  ) => Promise<IPayrollBatchResult>;
  update: (
    row: Pick<IPlannedDeduction, 'id' | 'updated_at'>,
    payload: IPlannedDeductionPayload,
    files: IDocumentFileChanges,
  ) => Promise<unknown>;
  /** Ссылка на файл планового удержания — путь раздела. */
  fileUrl: DocumentFileUrl;
}

interface IPlannedDeductionFormProps {
  /** Передано — правка этого планового (сотрудник не меняется); нет — добавление. */
  deduction?: IPlannedDeduction;
  kinds: readonly IStaffDeductionKind[];
  api: IPlannedDeductionEditorApi;
  /** Поверх другого окна («Справочник» «Зарплаты»). */
  raised?: boolean;
  onClose: () => void;
  /** После сохранения и после отказа «уже изменили» — таблицы перечитываются. */
  onSaved: () => void;
}

const isNotEditable = (candidate: PlannedCandidate): boolean => candidate.can_edit === false;

/**
 * «Добавить сотрудника» и ✎ на вкладке «Плановые удержания» (кадры и «Справочник» «Зарплаты», миграция 357):
 * сотрудник, вид, подвид, сумма ₽/мес, «С месяца» и «По месяц» (пусто — бессрочно). В каждом месяце периода
 * удерживается вся сумма; галочка «Последний месяц» (миграция 362) — в месяце «По месяц» своя сумма. Галочка
 * ставится всегда; пока у периода нет последнего месяца («Бессрочно», период в месяц) — подсказка под ней, а
 * «Сохранить» подсвечивает «По месяц». Месяцы выбираются сеткой (MonthSelect), не длинным списком. Ошибка сервера
 * (пересечение, «уже изменили») — под полями, ввод не теряется.
 */
export const PlannedDeductionForm: FC<IPlannedDeductionFormProps> = ({ deduction, kinds, api, raised, onClose, onSaved }) => {
  const errorId = useId();
  const lastMonthHintId = useId();
  const monthFromLabelId = useId();
  const monthToLabelId = useId();
  const isEdit = deduction !== undefined;
  const [currentMonth] = useState(() => moscowTodayIso().slice(0, 7));
  const [employee, setEmployee] = useState<PlannedCandidate | null>(null);
  const [kindId, setKindId] = useState<number | null>(deduction?.kind_id ?? null);
  const [subkindId, setSubkindId] = useState<number | null>(deduction?.subkind_id ?? null);
  const [amount, setAmount] = useState(rateAmountInputValue(deduction?.amount));
  const [monthFrom, setMonthFrom] = useState(deduction?.month_from ?? currentMonth);
  const [monthTo, setMonthTo] = useState(deduction?.month_to ?? '');
  const [lastMonth, setLastMonth] = useState(deduction?.last_month_amount != null);
  const [lastMonthAmount, setLastMonthAmount] = useState(rateAmountInputValue(deduction?.last_month_amount));
  const attachments = useDeductionAttachments(deduction, api.fileUrl);
  const [error, setError] = useState<{ field: PlannedDeductionField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const kindOptions = useMemo(() => withKeptKind(kinds, deduction), [kinds, deduction]);
  const fromOptions = useMemo(
    () => plannedFromMonthOptions(currentMonth, deduction?.month_from),
    [currentMonth, deduction?.month_from],
  );
  const toOptions = useMemo(
    () => plannedToMonthOptions(monthFrom, currentMonth, deduction?.month_to),
    [monthFrom, currentMonth, deduction?.month_to],
  );

  const periodError = plannedLastMonthPeriodError(monthFrom, monthTo);
  // Та же ошибка после «Сохранить» уже видна внизу окна — подсказку под галочкой не дублируем.
  const lastMonthHint = lastMonth && periodError !== null && error?.field !== 'month_to' ? periodError : null;

  const clearError = () => setError(null);
  const invalid = (field: PlannedDeductionField): true | undefined => (error?.field === field ? true : undefined);

  /** Смена вида или подвида: сумму по умолчанию подставляем, введённую руками — не трогаем. */
  const changeSelection = (nextKindId: number | null, nextSubkindId: number | null) => {
    const previousDefault = deductionDefaultAmount(kindOptions, kindId, subkindId);
    const nextDefault = deductionDefaultAmount(kindOptions, nextKindId, nextSubkindId);
    setAmount(current => amountAfterKindChange(current, previousDefault, nextDefault));
    setKindId(nextKindId);
    setSubkindId(nextSubkindId);
    clearError();
  };

  const changeMonthFrom = (value: string) => {
    setMonthFrom(value);
    setMonthTo(current => monthToAfterFromChange(current, value));
    clearError();
  };

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parsePlannedDeduction({
      selected: isEdit || employee !== null, kindId, subkindId, amount, monthFrom, monthTo, lastMonth, lastMonthAmount,
      comment: attachments.comment,
    });
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (isEdit) await api.update(deduction, parsed.payload, attachments.changes);
      else await api.add(employee!.id, parsed.payload, attachments.newFiles);
      onSaved();
      requestClose();
    } catch (err) {
      // Строку или её файлы изменили в соседнем окне — таблицы перечитываются, ввод остаётся.
      if (err instanceof ApiError && (err.code === 'PLANNED_DEDUCTION_STALE' || err.code === 'FILES_STALE')) onSaved();
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  const { preview, closePreview } = attachments.fileOpen;

  return (
    <>
      <RegistryFormModal
        title={isEdit ? 'Плановое удержание' : 'Добавить сотрудника'}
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
                if (value) changeMonthFrom(monthForDismissed(monthFrom, value.dismissal_date));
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

        <label className={styles.field}>
          <span className={styles.label}>Сумма, ₽/мес</span>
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
              onChange={value => { setMonthTo(value); clearError(); }}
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
              aria-describedby={error ? errorId : undefined}
              clearLabel="Очистить сумму в последнем месяце"
            />
          </label>
        )}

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
