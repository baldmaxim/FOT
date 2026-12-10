import { useId, useMemo, useRef, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useDebouncedValue } from '../../../hooks/useDebouncedValue';
import {
  DISTRIBUTION_KEY,
  stalePreviewOf,
  type IDeductionDistributionApi,
  type IDistributionBrigade,
  type IDistributionDocument,
} from '../../../services/deductionDistributionService';
import { distributionSaveBlock, distributionTotals, supervisorShort } from '../../../utils/deductionDistribution';
import { formatMoney } from '../../../utils/formatMoney';
import { moscowCurrentMonth, shiftMonth } from '../../../utils/moscowDate';
import { cx } from '../../../utils/motion';
import { rateAmountInputValue } from '../../../utils/payrollDictionary';
import { oneTimeMonthOptions, parsePositiveAmount } from '../../../utils/payrollRegistryForms';
import { ModalShell } from '../../ui/ModalShell';
import formStyles from '../../ui/registry/RegistryFormModal.module.css';
import styles from './DeductionDistribution.module.css';
import { DistributionEmployeeList } from './DistributionEmployeeList';
import { DistributionSiteFields, type IDistributionSupervisorOption } from './DistributionSiteFields';
import { useDistributionPreview } from './useDistributionPreview';

interface IDeductionDistributionModalProps {
  api: IDeductionDistributionApi;
  /** Передан — пересчёт этого документа (месяц не меняется); нет — новый. */
  document?: IDistributionDocument;
  raised?: boolean;
  onClose: () => void;
  /** Записано или документ изменился у другого — перечитать таблицы. */
  onSaved: () => void;
}

/** Отказы, после которых окно не сохранит: документ изменили, удалили или он вне охвата — открыть заново. */
const FINAL_CODES = new Set(['DISTRIBUTION_STALE', 'DOCUMENT_DELETED', 'OUT_OF_SCOPE', 'NOT_FOUND', 'DISTRIBUTION_DISABLED']);

const sortedStrings = (values: Iterable<string>): string[] => [...new Set(values)].sort();
const sortedNumbers = (values: Iterable<number>): number[] => [...new Set(values)].sort((a, b) => a - b);

/**
 * «Питание на участок» (миграции 404, 406): начальник участка → бригады, объект, месяц, сумма — сервер делит её по
 * дням табеля на объекте; ✕ убирает рабочего (его дни выходят из Σ). Один документ: ✎ — новая версия «было → станет».
 * Сохраняется ровно показанное (хеш превью); табель изменился — сервер присылает новый расчёт, сохранить ещё раз.
 */
export const DeductionDistributionModal: FC<IDeductionDistributionModalProps> = ({
  api, document, raised = false, onClose, onSaved,
}) => {
  const titleId = useId();
  const errorId = useId();
  const toast = useToast();
  // Ключ повтора: двойной клик и повтор после обрыва — тот же документ.
  const operationId = useRef(crypto.randomUUID());
  const currentMonth = moscowCurrentMonth();
  const [month, setMonth] = useState(document?.month ?? shiftMonth(currentMonth, -1));
  const [supervisorId, setSupervisorId] = useState<number | null>(document?.supervisor_employee_id ?? null);
  const [brigadeIds, setBrigadeIds] = useState<string[]>(() => sortedStrings(document?.brigade_ids ?? []));
  // Бригады в списке галочек, включая снятые и добавленные (снятая остаётся, чтобы вернуть).
  const [listedIds, setListedIds] = useState<string[]>(() => document?.brigade_ids ?? []);
  // Выбранный объект; null — сервер возьмёт объект с наибольшим числом дней (смена участка, бригад, месяца).
  const [objectId, setObjectId] = useState<string | null>(document?.object_id ?? null);
  const [excludedIds, setExcludedIds] = useState<number[]>(() => sortedNumbers(document?.excluded_employee_ids ?? []));
  const [amountRaw, setAmountRaw] = useState(document ? rateAmountInputValue(document.total_amount) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);

  const sites = useQuery({ queryKey: [...DISTRIBUTION_KEY, 'sites'], queryFn: ({ signal }) => api.sites(signal), staleTime: 60_000 });
  const debouncedRaw = useDebouncedValue(amountRaw, 350);
  const parsed = debouncedRaw.trim() ? parsePositiveAmount(debouncedRaw) : null;
  const amount = parsed && 'amount' in parsed ? parsed.amount : null;
  const amountError = parsed && 'error' in parsed ? parsed.error : null;

  const preview = useDistributionPreview(api, {
    distributionId: document?.id ?? null, month, supervisorId, brigadeIds, objectId, excludedIds, amount,
  }, debouncedRaw === amountRaw);

  const brigadeNames = useMemo(() => {
    const names = new Map<string, string>();
    document?.brigade_ids.forEach((id, index) => names.set(id, document.brigade_names[index] ?? id));
    for (const brigade of sites.data?.brigades ?? []) names.set(brigade.id, brigade.name);
    for (const site of sites.data?.sites ?? []) for (const brigade of site.brigades) names.set(brigade.id, brigade.name);
    for (const brigade of preview.base?.brigades ?? []) names.set(brigade.id, brigade.name);
    return names;
  }, [document, sites.data, preview.base]);

  const supervisors = useMemo<IDistributionSupervisorOption[]>(() => {
    const options = (sites.data?.sites ?? []).map(site => ({ id: site.supervisor_employee_id, name: site.supervisor_name }));
    if (document?.supervisor_employee_id != null && !options.some(option => option.id === document.supervisor_employee_id)) {
      options.unshift({ id: document.supervisor_employee_id, name: document.supervisor_name });
    }
    return options;
  }, [sites.data, document]);

  const listed: Array<IDistributionBrigade & { checked: boolean }> = listedIds.map(id => ({
    id, name: brigadeNames.get(id) ?? 'Бригада', checked: brigadeIds.includes(id),
  }));
  const addable = (sites.data?.brigades ?? []).filter(brigade => !listedIds.includes(brigade.id));

  const busy = saving || locked;
  const changed = () => { setError(null); };
  const chooseSupervisor = (id: number) => {
    const site = sites.data?.sites.find(item => item.supervisor_employee_id === id);
    const ids = site?.brigades.map(brigade => brigade.id) ?? [];
    setSupervisorId(id);
    setListedIds(ids);
    setBrigadeIds(sortedStrings(ids));
    setObjectId(null);
    changed();
  };
  const toggleBrigade = (id: string) => {
    setBrigadeIds(current => (current.includes(id) ? current.filter(item => item !== id) : sortedStrings([...current, id])));
    setObjectId(null);
    changed();
  };
  const addBrigade = (id: string) => {
    setListedIds(current => [...current, id]);
    setBrigadeIds(current => sortedStrings([...current, id]));
    setObjectId(null);
    changed();
  };
  const toggleEmployee = (employeeId: number) => {
    setExcludedIds(current => (current.includes(employeeId)
      ? current.filter(id => id !== employeeId)
      : sortedNumbers([...current, employeeId])));
    changed();
  };

  const block = supervisorId === null || brigadeIds.length === 0
    ? 'Выберите начальника участка и бригады'
    : distributionSaveBlock({ pending: preview.pending, rows: preview.rows, split: preview.split });
  const previewError = preview.error instanceof ApiError ? preview.error.message : preview.error ? 'Не удалось рассчитать' : null;

  const submit = async (requestClose: () => void) => {
    const previewObjectId = preview.objectId;
    if (busy || block || !preview.split?.preview_hash || amount === null || supervisorId === null || !previewObjectId) return;
    setSaving(true);
    setError(null);
    const params = {
      month,
      supervisor_employee_id: supervisorId,
      brigade_ids: brigadeIds,
      excluded_employee_ids: excludedIds,
      object_id: previewObjectId,
      total_amount: amount,
      preview_hash: preview.split.preview_hash,
    };
    const totals = distributionTotals(preview.rows);
    try {
      if (document) {
        await api.update(document.id, { ...params, revision: document.revision });
        toast.success(`Пересчитано: ${totals.count} сотр., ${formatMoney(totals.kopecks / 100)}`);
      } else {
        const { replayed } = await api.create({ ...params, operation_id: operationId.current });
        toast.success(replayed ? 'Уже сохранено' : `Сохранено: ${totals.count} сотр., ${formatMoney(totals.kopecks / 100)}`);
      }
      onSaved();
      requestClose();
    } catch (err) {
      const fresh = stalePreviewOf(err);
      if (fresh) preview.replaceBase(fresh);
      if (err instanceof ApiError && err.code && FINAL_CODES.has(err.code)) {
        setLocked(true);
        onSaved();
      }
      setError(err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить');
    } finally {
      setSaving(false);
    }
  };

  const title = document
    ? `Питание на участок: пересчёт (${supervisorShort(document.supervisor_name)})`
    : 'Питание на участок';

  return (
    <ModalShell
      onClose={onClose}
      overlayClassName={raised ? `${formStyles.overlay} ${formStyles.overlayRaised}` : formStyles.overlay}
      containerClassName={cx(formStyles.container, styles.container)}
      closeOnEscape={!saving}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <form
          className={formStyles.form}
          onSubmit={event => { event.preventDefault(); void submit(requestClose); }}
          noValidate
        >
          <header className={formStyles.header}>
            <h2 id={titleId} className={formStyles.title}>{title}</h2>
            <button type="button" className={formStyles.closeButton} onClick={requestClose} disabled={saving} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>

          <div className={cx(formStyles.body, styles.body)}>
            <div className={styles.fields}>
              <DistributionSiteFields
                supervisors={supervisors}
                supervisorId={supervisorId}
                onSupervisorChange={chooseSupervisor}
                brigades={listed}
                onToggleBrigade={toggleBrigade}
                addable={addable}
                onAddBrigade={addBrigade}
                objects={preview.objectChoice.objects}
                objectId={preview.objectChoice.selectedId}
                objectName={preview.base?.object_name ?? null}
                onObjectChange={value => { setObjectId(value); changed(); }}
                month={month}
                monthOptions={document ? null : oneTimeMonthOptions(currentMonth)}
                onMonthChange={value => { setMonth(value); setObjectId(null); changed(); }}
                amount={amountRaw}
                onAmountChange={value => { setAmountRaw(value); changed(); }}
                amountError={amountError}
                sitesLoading={sites.isLoading}
                disabled={busy}
                describedBy={error ? errorId : undefined}
              />
              {(error || previewError) && (
                <p id={errorId} className={formStyles.error} role="alert">{error ?? previewError}</p>
              )}
            </div>

            {preview.base ? (
              <DistributionEmployeeList
                rows={preview.rows}
                removed={preview.base.removed}
                perDay={preview.split?.per_day ?? null}
                warnings={preview.base.warnings}
                brigadeNames={brigadeNames}
                editing={Boolean(document)}
                pending={preview.pending}
                onToggle={toggleEmployee}
                disabled={busy}
              />
            ) : (
              <p className={styles.placeholder}>
                {supervisorId === null || brigadeIds.length === 0 ? 'Выберите начальника участка и бригады — здесь появятся рабочие и их дни.' : 'Считаем дни по табелю…'}
              </p>
            )}
          </div>

          <footer className={cx(formStyles.footer, styles.footer)}>
            {block && !saving && <span className={styles.blockHint}>{block}</span>}
            <button type="button" className={formStyles.secondaryButton} onClick={requestClose} disabled={saving}>
              {locked ? 'Закрыть' : 'Отмена'}
            </button>
            <button type="submit" className={formStyles.primaryButton} disabled={busy || block !== null}>
              {saving ? 'Сохраняем…' : document ? 'Пересчитать' : 'Сохранить'}
            </button>
          </footer>
        </form>
      )}
    </ModalShell>
  );
};
