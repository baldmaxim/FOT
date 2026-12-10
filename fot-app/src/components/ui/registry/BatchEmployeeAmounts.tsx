import { useId, type ReactElement } from 'react';
import { X } from 'lucide-react';

import { BATCH_MAX_EMPLOYEES, batchTotal, type IBatchCandidate, type IBatchPick } from '../../../utils/employeeBatch';
import { formatDate, formatMoney } from '../../../utils/formatMoney';
import { ClearableInput } from '../ClearableInput';
import styles from './BatchEmployeeAmounts.module.css';

interface IBatchEmployeeAmountsProps<C extends IBatchCandidate> {
  picks: readonly IBatchPick<C>[];
  /** «Сумма всем» — подсказка в пустом поле строки. */
  commonAmount: string;
  /** Ошибки строк: id сотрудника → текст. */
  errors: ReadonlyMap<number, string>;
  onAmountChange: (employeeId: number, amount: string) => void;
  onRemove: (employeeId: number) => void;
  disabled: boolean;
  /** Плановые — сумма в месяц: «₽/мес» в подписи поля и итоге. */
  perMonth?: boolean;
}

/**
 * Выбранные в окне «на нескольких» (доплаты и удержания): «Выбрано: N из 100», строка — ФИО, отдел и должность, пометка
 * уволенного, своя сумма и ✕; пустая сумма строки — «Сумма всем». Внизу итог в копейках. Список прокручивается сам
 * (RegistryBatchLayout: на широком окне — правая колонка). На телефоне сумма под ФИО, с 480px — в строку.
 */
export const BatchEmployeeAmounts = <C extends IBatchCandidate>({
  picks, commonAmount, errors, onAmountChange, onRemove, disabled, perMonth = false,
}: IBatchEmployeeAmountsProps<C>): ReactElement => {
  const titleId = useId();
  const unit = perMonth ? '₽/мес' : '₽';
  const total = batchTotal(picks, commonAmount);

  return (
    <section className={styles.block} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.title}>
        Выбрано: {picks.length} из {BATCH_MAX_EMPLOYEES}
      </h3>
      {picks.length === 0 ? (
        <p className={styles.empty}>Найдите сотрудников поиском по ФИО и нажмите на нужных.</p>
      ) : (
        <ul className={styles.list} aria-label="Выбранные сотрудники">
          {picks.map(({ candidate, amount }) => {
            const name = candidate.full_name ?? `#${candidate.id}`;
            const error = errors.get(candidate.id) ?? null;
            const meta = [candidate.department, candidate.position].filter(Boolean).join(' · ');
            return (
              <li key={candidate.id} className={error ? `${styles.row} ${styles.rowInvalid}` : styles.row}>
                <div className={styles.who}>
                  <span className={styles.name}>{name}</span>
                  {meta && <span className={styles.meta}>{meta}</span>}
                  {candidate.dismissal_date && (
                    <span className={styles.fired}>Уволен {formatDate(candidate.dismissal_date)}</span>
                  )}
                </div>
                <ClearableInput
                  className={styles.amount}
                  value={amount}
                  onValueChange={value => onAmountChange(candidate.id, value)}
                  placeholder={commonAmount.trim() || `Сумма, ${unit}`}
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={disabled}
                  aria-label={`Сумма, ${unit}: ${name}`}
                  aria-invalid={error ? true : undefined}
                  clearLabel={`Очистить сумму: ${name}`}
                />
                <button
                  type="button"
                  className={styles.remove}
                  onClick={() => onRemove(candidate.id)}
                  disabled={disabled}
                  aria-label={`Убрать: ${name}`}
                >
                  <X size={16} aria-hidden="true" />
                </button>
                {error && <p className={styles.rowError}>{error}</p>}
              </li>
            );
          })}
        </ul>
      )}
      {picks.length > 0 && (
        <p className={styles.total} aria-live="polite">
          Итого: {total.count} сотр. · {formatMoney(total.cents / 100)}{perMonth ? '/мес' : ''}
          {total.missing > 0 && <span className={styles.missing}> · без суммы: {total.missing}</span>}
        </p>
      )}
    </section>
  );
};
