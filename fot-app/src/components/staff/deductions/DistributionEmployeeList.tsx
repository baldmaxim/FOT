import type { FC } from 'react';
import { TriangleAlert, Undo2, X } from 'lucide-react';

import type { IDistributionRemovedRow, IDistributionRow } from '../../../services/deductionDistributionService';
import { distributionTotals, formatDays } from '../../../utils/deductionDistribution';
import { formatDate, formatMoney } from '../../../utils/formatMoney';
import { cx } from '../../../utils/motion';
import styles from './DeductionDistribution.module.css';

interface IDistributionEmployeeListProps {
  rows: readonly IDistributionRow[];
  /** Правка: строки документа, которых в новом расчёте нет (выбывают). */
  removed: readonly IDistributionRemovedRow[];
  perDay: string | null;
  warnings: readonly string[];
  brigadeNames: ReadonlyMap<string, string>;
  /** Правка документа — «было → станет». */
  editing: boolean;
  /** Идёт расчёт: доли прежних параметров не показываются. */
  pending: boolean;
  onToggle: (employeeId: number) => void;
  disabled: boolean;
}

/** «бр.Менгбоев» или «бр.Менгбоев 20 · бр.Жабаров 10» (перевод внутри месяца). */
const brigadeLabel = (days: Record<string, number>, names: ReadonlyMap<string, string>): string => {
  const entries = Object.entries(days);
  if (entries.length === 1) return names.get(entries[0][0]) ?? 'Бригада';
  return entries.map(([id, count]) => `${names.get(id) ?? 'Бригада'} ${count}`).join(' · ');
};

const daysLabel = (days: number): string => `${formatDays(days)} дн.`;

/**
 * Правая колонка окна «Питание на участок»: «Рабочие: N · Σ дней D · ≈ X ₽ за день», предупреждения (не запрет),
 * строки «ФИО · бригада · дни · сумма · ✕», пометки «Уволен dd.mm» и «проверьте переводы», причина отказа в строке,
 * при правке — «было → станет» и выбывающие. Внизу итог — ровно сумма участка. Список прокручивается сам.
 */
export const DistributionEmployeeList: FC<IDistributionEmployeeListProps> = ({
  rows, removed, perDay, warnings, brigadeNames, editing, pending, onToggle, disabled,
}) => {
  const totals = distributionTotals(rows);

  return (
    <section className={styles.listPanel} aria-label="Рабочие участка" aria-busy={pending}>
      <p className={styles.summary}>
        Рабочие: {totals.count} · Σ дней {formatDays(totals.days)}
        {perDay && !pending && <> · ≈ {formatMoney(perDay)} за день</>}
      </p>

      {warnings.length > 0 && (
        <ul className={styles.warnings}>
          {warnings.map(text => (
            <li key={text} className={styles.warning}>
              <TriangleAlert size={14} aria-hidden="true" className={styles.warningIcon} />
              <span>{text}</span>
            </li>
          ))}
        </ul>
      )}

      <ul className={styles.rows}>
        {rows.map(row => {
          const refused = !row.excluded && row.refusal !== null;
          // Сумма не введена — «—»; «…» — только пока считается.
          const after = row.excluded ? 'убран' : pending ? '…' : row.amount === null ? '—' : formatMoney(row.amount);
          return (
            <li key={row.employee_id} className={cx(styles.row, row.excluded && styles.rowExcluded, refused && styles.rowRefused)}>
              <div className={styles.who}>
                <span className={styles.name}>{row.full_name}</span>
                <span className={styles.meta}>{brigadeLabel(row.brigade_days, brigadeNames)} · {daysLabel(row.days)}</span>
                {(row.dismissal_date || row.transfers_check) && (
                  <span className={styles.tags}>
                    {row.dismissal_date && <span className={styles.tag}>Уволен {formatDate(row.dismissal_date).slice(0, 5)}</span>}
                    {row.transfers_check && <span className={styles.tag}>проверьте переводы</span>}
                  </span>
                )}
                {row.refusal && <span className={refused ? styles.refusal : styles.meta}>{row.refusal}</span>}
              </div>
              <div className={styles.amount}>
                {editing && (
                  <span className={styles.previous}>
                    {row.previous ? `${formatMoney(row.previous.amount)} · ${daysLabel(row.previous.days)}` : 'не было'} →
                  </span>
                )}
                <span className={styles.next}>{after}</span>
              </div>
              <button
                type="button"
                className={styles.toggle}
                onClick={() => onToggle(row.employee_id)}
                disabled={disabled}
                aria-label={row.excluded ? `Вернуть в расчёт: ${row.full_name}` : `Убрать из расчёта: ${row.full_name}`}
                title={row.excluded ? 'Вернуть' : 'Убрать: дни выйдут из Σ, сумма разделится на остальных'}
              >
                {row.excluded ? <Undo2 size={16} aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
              </button>
            </li>
          );
        })}
        {removed.map(row => (
          <li key={`removed-${row.employee_id}`} className={cx(styles.row, styles.rowExcluded)}>
            <div className={styles.who}>
              <span className={styles.name}>{row.full_name}</span>
              <span className={styles.meta}>Нет дней в бригадах участка за месяц — строка будет удалена</span>
            </div>
            <div className={styles.amount}>
              <span className={styles.previous}>{formatMoney(row.amount)} · {daysLabel(row.days)} →</span>
              <span className={styles.next}>удаляется</span>
            </div>
          </li>
        ))}
      </ul>

      <p className={styles.total} aria-live="polite">
        Итого: {totals.count} сотр. · {pending ? '…' : formatMoney(totals.kopecks / 100)}
      </p>
    </section>
  );
};
