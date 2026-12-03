import { useId, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { payroll1cPayoutsService, type IPayoutReconcileRow } from '../../services/payroll1cPayoutsService';
import { formatDate } from '../../utils/formatMoney';
import { invalidatePayoutQueries } from '../../utils/payroll1cEdit';
import {
  formatMskDateTime,
  RECONCILE_STATUS_LABELS,
  reconcileMoney,
  reconcileResultLabel,
  reconcileState1cLabel,
  reconcileStateFotLabel,
} from '../../utils/payroll1cReconcile';
import { ModalShell } from '../ui/ModalShell';
import form from '../ui/registry/RegistryFormModal.module.css';
import styles from './Payroll1cReconcile.module.css';

interface IPayroll1cReconcileRowModalProps {
  row: IPayoutReconcileRow;
  /** Месяц и «присланы с» сверки — с ними сервер перепроверяет снятие. */
  month: string;
  since: string;
  /** «Снять — нет в 1С»: правка «Расчётов» и весь штат. */
  canEdit: boolean;
  onClose: () => void;
  /** «Открыть ведомость» — окно ведомости журнала. */
  onOpenDocument?: () => void;
}

const amount = (value: string | null): string => (value === null ? '—' : reconcileMoney(value));
const count = (value: number | null): string => (value === null ? '—' : String(value));

/**
 * «Сверка с 1С» → ведомость: статус и пояснение, что прислала 1С и что в ФОТ (версия, состояние, итог, строки), когда
 * прислана и что ответил ФОТ. «Открыть ведомость» — её состав; «Снять — нет в 1С» — у ведомости API, которую 1С с даты
 * «присланы с» не присылала (с подтверждением; сервер перепроверяет всё под блокировкой).
 */
export const Payroll1cReconcileRowModal: FC<IPayroll1cReconcileRowModalProps> = ({
  row, month, since, canEdit, onClose, onOpenDocument,
}) => {
  const titleId = useId();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const removable = canEdit && row.removable && row.document_id !== null && row.revision !== null;
  const title = `Ведомость № ${row.doc_number || '—'}${row.doc_date ? ` от ${formatDate(row.doc_date)}` : ''}`;

  const remove = async (requestClose: () => void) => {
    if (!removable || saving) return;
    const sinceText = since ? `с ${formatDate(since)}` : 'с начала журнала приёма';
    if (!window.confirm(`Снять ведомость № ${row.doc_number}? 1С не присылала её ${sinceText}. Её суммы уйдут из «Выплат на карту» `
      + 'и «Остатка». Если 1С пришлёт её снова — ведомость вернётся.')) return;
    setSaving(true);
    setError(null);
    try {
      const result = await payroll1cPayoutsService.removeMissing(row.document_id as number, row.revision as number, month, since);
      await invalidatePayoutQueries(queryClient);
      toast.success(result.action === 'removed' ? 'Ведомость снята — нет в 1С' : 'Ведомость уже снята');
      for (const warning of result.warnings) toast.info(warning);
      requestClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) void invalidatePayoutQueries(queryClient);
      setError(err instanceof ApiError && err.message ? err.message : 'Не удалось снять ведомость');
      setSaving(false);
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      overlayClassName={`${form.overlay} ${form.overlayRaised}`}
      containerClassName={form.container}
      closeOnEscape={!saving}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <div className={form.form}>
          <header className={form.header}>
            <h2 id={titleId} className={form.title}>{title}</h2>
            <button type="button" className={form.closeButton} onClick={requestClose} disabled={saving} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>

          <div className={form.body}>
            <p className={styles.rowStatus} data-status={row.status}>{RECONCILE_STATUS_LABELS[row.status]}</p>
            {row.note && <p className={form.hint}>{row.note}</p>}
            <table className={styles.compare}>
              <thead>
                <tr><th scope="col" aria-label="Реквизит" /><th scope="col">1С</th><th scope="col">ФОТ</th></tr>
              </thead>
              <tbody>
                <tr><th scope="row">Версия</th><td>{row.version_1c ?? '—'}</td><td>{row.version_fot ?? '—'}</td></tr>
                <tr><th scope="row">Состояние</th><td>{reconcileState1cLabel(row.state_1c)}</td><td>{reconcileStateFotLabel(row.state_fot)}</td></tr>
                <tr><th scope="row">Итог</th><td>{amount(row.total_1c)}</td><td>{amount(row.total_fot)}</td></tr>
                <tr><th scope="row">Строк</th><td>{count(row.lines_1c)}</td><td>{count(row.lines_fot)}</td></tr>
                <tr><th scope="row">Сумма строк</th><td>{amount(row.lines_amount_1c)}</td><td>{amount(row.lines_amount_fot)}</td></tr>
              </tbody>
            </table>
            <p className={form.hint}>
              Прислана: {formatMskDateTime(row.received_at)} · ответ ФОТ: {reconcileResultLabel(row.result)}
            </p>
            {error && <p className={form.error} role="alert">{error}</p>}
          </div>

          {(onOpenDocument || removable) && (
            <footer className={form.footer}>
              {onOpenDocument && (
                <button type="button" className={form.secondaryButton} onClick={onOpenDocument} disabled={saving}>
                  Открыть ведомость
                </button>
              )}
              {removable && (
                <button type="button" className={form.primaryButton} onClick={() => { void remove(requestClose); }} disabled={saving}>
                  {saving ? 'Снимаем…' : 'Снять — нет в 1С'}
                </button>
              )}
            </footer>
          )}
        </div>
      )}
    </ModalShell>
  );
};
