import { useId, useMemo, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { payroll1cPayoutsService, type IPayoutJournalDoc } from '../../services/payroll1cPayoutsService';
import { formatDate } from '../../utils/formatMoney';
import { payoutOrganizationLabel } from '../../utils/payroll1cJournal';
import {
  headerDraftOf,
  invalidatePayoutQueries,
  parseHeaderDraft,
  PAYOUT_COMMENT_MAX,
  PAYOUT_METHOD_MAX,
  PAYOUT_NUMBER_MAX,
  PAYOUT_ORGANIZATION_INNS,
  payoutMonthChoices,
  type IPayoutHeaderDraft,
  type PayoutEditField,
} from '../../utils/payroll1cEdit';
import { ClearableInput } from '../ui/ClearableInput';
import { DateInput } from '../ui/DateInput';
import { MonthSelect } from '../ui/MonthSelect';
import { RegistryFormModal } from '../ui/registry/RegistryFormModal';
import styles from '../ui/registry/RegistryFormModal.module.css';

interface IPayroll1cHeaderFormProps {
  doc: IPayoutJournalDoc;
  /** Виды ведомостей журнала — подсказки поля «Вид». */
  methodOptions: readonly string[];
  onClose: () => void;
}

/**
 * «Ведомости 1С» → ✎ ведомости: дата, номер, организация, период, вид и комментарий. Отправляется ревизия, которую видел
 * пользователь: ведомость за это время изменили (1С, другой пользователь) — текст сервера, журнал перечитывается.
 * Новая версия ведомости из 1С заменит эти поля данными 1С (решение 01.12.2026).
 */
export const Payroll1cHeaderForm: FC<IPayroll1cHeaderFormProps> = ({ doc, methodOptions, onClose }) => {
  const errorId = useId();
  const methodsId = useId();
  const periodLabelId = useId();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<IPayoutHeaderDraft>(() => headerDraftOf(doc));
  const [error, setError] = useState<{ field: PayoutEditField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const periodOptions = useMemo(() => payoutMonthChoices(doc.period_month), [doc.period_month]);

  const set = <K extends keyof IPayoutHeaderDraft>(key: K, value: IPayoutHeaderDraft[K]) => {
    setDraft(prev => ({ ...prev, [key]: value }));
    setError(null);
  };
  const invalid = (field: PayoutEditField) => error?.field === field || undefined;
  const describedBy = error ? errorId : undefined;

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseHeaderDraft(draft);
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await payroll1cPayoutsService.editHeader(doc.id, doc.revision, parsed.payload);
      await invalidatePayoutQueries(queryClient);
      if (result.action === 'unchanged') toast.info('Без изменений');
      else toast.success('Ведомость сохранена');
      for (const warning of result.warnings) toast.info(warning);
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidatePayoutQueries(queryClient);
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title={`Ведомость № ${doc.doc_number} от ${formatDate(doc.doc_date)}`}
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      raised
    >
      {/* Не <label>: внутри поля даты — кнопка календаря, клик по подписи открыл бы её. */}
      <div className={styles.dates}>
        <div className={styles.field}>
          <span className={styles.label}>Дата</span>
          <DateInput
            value={draft.docDate}
            onChange={value => set('docDate', value)}
            className={error?.field === 'doc_date' ? `${styles.dateInput} ${styles.dateInvalid}` : styles.dateInput}
            disabled={saving}
          />
        </div>
        <label className={styles.field}>
          <span className={styles.label}>Номер</span>
          <ClearableInput
            value={draft.docNumber}
            onValueChange={value => set('docNumber', value)}
            maxLength={PAYOUT_NUMBER_MAX}
            autoComplete="off"
            disabled={saving}
            aria-invalid={invalid('doc_number')}
            aria-describedby={describedBy}
            clearLabel="Очистить номер"
          />
        </label>
      </div>

      <div className={styles.dates}>
        <label className={styles.field}>
          <span className={styles.label}>Организация</span>
          <select
            className={styles.select}
            value={draft.organizationInn}
            onChange={event => set('organizationInn', event.target.value)}
            disabled={saving}
            aria-invalid={invalid('organization_inn')}
          >
            {PAYOUT_ORGANIZATION_INNS.map(inn => <option key={inn} value={inn}>{payoutOrganizationLabel(inn)}</option>)}
          </select>
        </label>
        <div className={styles.field}>
          <span id={periodLabelId} className={styles.label}>Период</span>
          <MonthSelect
            value={draft.periodMonth}
            options={periodOptions}
            onChange={value => set('periodMonth', value)}
            disabled={saving}
            invalid={error?.field === 'period_month'}
            labelledBy={periodLabelId}
            describedBy={describedBy}
            className={styles.select}
          />
        </div>
      </div>

      <label className={styles.field}>
        <span className={styles.label}>Вид</span>
        <ClearableInput
          value={draft.paymentMethod}
          onValueChange={value => set('paymentMethod', value)}
          list={methodsId}
          maxLength={PAYOUT_METHOD_MAX}
          autoComplete="off"
          disabled={saving}
          aria-invalid={invalid('payment_method')}
          aria-describedby={describedBy}
          clearLabel="Очистить вид"
        />
        <datalist id={methodsId}>
          {methodOptions.map(method => <option key={method} value={method} />)}
        </datalist>
      </label>

      <label className={styles.field}>
        <span className={styles.label}>Комментарий</span>
        <ClearableInput
          value={draft.comment}
          onValueChange={value => set('comment', value)}
          maxLength={PAYOUT_COMMENT_MAX}
          autoComplete="off"
          disabled={saving}
          aria-invalid={invalid('comment')}
          aria-describedby={describedBy}
          clearLabel="Очистить комментарий"
        />
      </label>
    </RegistryFormModal>
  );
};
