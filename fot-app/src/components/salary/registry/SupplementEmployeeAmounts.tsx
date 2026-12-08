import type { FC } from 'react';
import { X } from 'lucide-react';

import { formatDate, formatMoney } from '../../../utils/formatMoney';
import { oneTimeBatchTotal, type IOneTimeBatchPick } from '../../../utils/oneTimeSupplementBatch';
import { ClearableInput } from '../../ui/ClearableInput';
import styles from './SupplementEmployeeAmounts.module.css';

interface ISupplementEmployeeAmountsProps {
  picks: readonly IOneTimeBatchPick[];
  /** «Сумма всем» — подсказка в пустом поле строки. */
  commonAmount: string;
  /** Ошибки строк: id сотрудника → текст. */
  errors: ReadonlyMap<number, string>;
  onAmountChange: (employeeId: number, amount: string) => void;
  onRemove: (employeeId: number) => void;
  disabled: boolean;
}

/**
 * Выбранные в окне «Разовая доплата»: строка — ФИО, отдел, пометка уволенного, своя сумма и ✕. Пустая сумма строки —
 * «Сумма всем». Внизу итог в копейках. На телефоне сумма под ФИО, с 480px — в строку.
 */
export const SupplementEmployeeAmounts: FC<ISupplementEmployeeAmountsProps> = ({
  picks, commonAmount, errors, onAmountChange, onRemove, disabled,
}) => {
  if (picks.length === 0) return null;
  const total = oneTimeBatchTotal(picks, commonAmount);

  return (
    <div className={styles.block}>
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
                {candidate.employment_status === 'fired' && (
                  <span className={styles.fired}>Уволен {formatDate(candidate.dismissal_date)}</span>
                )}
              </div>
              <ClearableInput
                className={styles.amount}
                value={amount}
                onValueChange={value => onAmountChange(candidate.id, value)}
                placeholder={commonAmount.trim() || 'Сумма, ₽'}
                inputMode="decimal"
                autoComplete="off"
                disabled={disabled}
                aria-label={`Сумма, ₽: ${name}`}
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
      <p className={styles.total} aria-live="polite">
        Итого: {total.count} сотр. · {formatMoney(total.cents / 100)}
        {total.missing > 0 && <span className={styles.missing}> · без суммы: {total.missing}</span>}
      </p>
    </div>
  );
};
