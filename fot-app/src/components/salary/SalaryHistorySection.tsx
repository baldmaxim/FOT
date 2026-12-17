import { Fragment, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';

import {
  CALC_TYPE_LABELS,
  CONTRACT_TYPE_LABELS,
  payrollService,
  type IPayrollTermsChange,
  type IPlannedSupplementChange,
  type ISalaryChange,
  type PayrollCalcType,
} from '../../services/payrollService';
import { formatDate } from '../../utils/formatMoney';
import { toMoscowDateIso } from '../../utils/moscowDate';
import { formatPayrollMoney } from '../../utils/payrollFormat';
import { mergeHistory } from '../../utils/payrollHistory';
import { PayrollAuditChangeItem } from './PayrollAuditChangeItem';
import { PlannedDeductionChangeItem } from './PlannedDeductionChangeItem';
import styles from './PayrollDisclosure.module.css';

interface ISalaryHistorySectionProps {
  employeeId: number;
}

const UNIT: Record<PayrollCalcType, string> = { salary: '₽/мес', hourly: '₽/час' };

const formatAmount = (value: string | null, calcType: PayrollCalcType): string => {
  const money = formatPayrollMoney(value);
  return money === null ? '—' : `${money} ${UNIT[calcType]}`;
};

/** Разница NUMERIC-строкой равна нулю: «0.00», «-0.0000». */
const isZeroDiff = (diff: string): boolean => /^-?0(\.0+)?$/.test(diff);

/**
 * Разница приходит строкой NUMERIC со знаком. Знак рисуем сами («+» / «−»),
 * модуль — строкой без минуса: считать деньги в JS не нужно.
 */
const formatDelta = (change: ISalaryChange): { text: string; isDown: boolean } | null => {
  if (change.diff === null || isZeroDiff(change.diff)) return null;
  const isDown = change.diff.startsWith('-');
  const sign = isDown ? '−' : '+';
  const money = formatPayrollMoney(change.diff.replace(/^-/, ''));
  if (money === null) return null;
  const percent = change.diff_percent === null ? '' : ` (${sign}${change.diff_percent.replace(/^-/, '').replace('.', ',')}%)`;
  return { text: `${sign}${money} ₽${percent}`, isDown };
};

const formatPeriod = (change: ISalaryChange): string => (
  change.effective_to
    ? `с ${formatDate(change.effective_from)} по ${formatDate(change.effective_to)}`
    : `с ${formatDate(change.effective_from)}, действует`
);

const formatSupplement = (amount: string | null): string => {
  const money = formatPayrollMoney(amount);
  return money === null ? '—' : `${money} ₽/мес`;
};

const formatSupplementPeriod = (from: string | null, to: string | null): string =>
  (to ? `с ${formatDate(from)} по ${formatDate(to)}` : `с ${formatDate(from)}`);

/** «Изменил: ФИО · дата» — дата изменения по Москве: журнал упорядочен по ней. */
const formatAuthor = (change: IPayrollTermsChange): string => {
  const changedOn = formatDate(toMoscowDateIso(new Date(change.changed_at)));
  return change.changed_by_name ? `Изменил: ${change.changed_by_name} · ${changedOn}` : changedOn;
};

/** Комментарий плановой доплаты в истории: «нет» — «—». */
const formatSupplementComment = (comment: string | null | undefined): string => (comment ? `«${comment}»` : '—');

/**
 * Плановая доплата: назначена, заменена («было → стало») или снята. Комментарий (миграция 364): у назначенной —
 * строкой, у заменённой — «было → стало», если менялся; правка только комментария — без строки сумм.
 */
const renderSupplementChange = (change: IPlannedSupplementChange & { kind: 'supplement' }) => {
  const prevPeriod = formatSupplementPeriod(change.prev_date_from, change.prev_date_to);
  const samePeriod = change.prev_date_from === change.date_from && change.prev_date_to === change.date_to;
  const comment = change.comment ?? null;
  const prevComment = change.prev_comment ?? null;
  const commentChanged = change.action === 'changed' && comment !== prevComment;
  const onlyComment = commentChanged && samePeriod && change.prev_amount === change.amount;
  return (
    <li key={`supplement-${change.id}`} className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.itemSecondary}>
          {change.action === 'removed'
            ? 'Плановая доплата'
            : `Плановая доплата ${formatSupplementPeriod(change.date_from, change.date_to)}`}
        </span>
      </div>
      <div className={styles.amounts}>
        {change.action === 'assigned' && (
          <span className={styles.amount}>назначено {formatSupplement(change.amount)}</span>
        )}
        {change.action === 'changed' && !onlyComment && (
          <>
            <span className={styles.prevAmount}>
              было {formatSupplement(change.prev_amount)}{samePeriod ? '' : `, ${prevPeriod}`}
            </span>
            <span className={styles.prevAmount} aria-hidden="true">→</span>
            <span className={styles.amount}>стало {formatSupplement(change.amount)}</span>
          </>
        )}
        {change.action === 'removed' && (
          <>
            <span className={styles.amount}>снята</span>
            <span className={styles.prevAmount}>было {formatSupplement(change.prev_amount)}, {prevPeriod}</span>
          </>
        )}
      </div>
      {change.action === 'assigned' && comment && (
        <div className={styles.amounts}>
          <span className={`${styles.amount} ${styles.comment}`}>Комментарий: {formatSupplementComment(comment)}</span>
        </div>
      )}
      {commentChanged && (
        <div className={styles.amounts}>
          <span className={`${styles.prevAmount} ${styles.comment}`}>Комментарий: было {formatSupplementComment(prevComment)}</span>
          <span className={styles.prevAmount} aria-hidden="true">→</span>
          <span className={`${styles.amount} ${styles.comment}`}>стало {formatSupplementComment(comment)}</span>
        </div>
      )}
      <div className={styles.itemMeta}>{formatAuthor(change)}</div>
    </li>
  );
};

const AMOUNT_LABEL: Record<PayrollCalcType, string> = { salary: 'оклад', hourly: 'ставка' };

/** Сколько записей журнала видно сразу; дальше — «Показать ещё». */
const HISTORY_PAGE = 20;

/**
 * Проживание и проезд периода (17.12.2026): строка — только если сумма сменилась (у первой записи — если задана).
 * undefined — старый бэкенд без полей: строк нет.
 */
const renderCompensations = (change: ISalaryChange, isFirst: boolean) => (
  [['проживание', change.housing, change.prev_housing], ['проезд', change.travel, change.prev_travel]] as const
).map(([label, value, prev]) => {
  if (value === undefined) return null;
  if (isFirst) return value === null ? null : <Fragment key={label}>{renderPart(label, value, undefined, '₽/мес')}</Fragment>;
  return (prev ?? null) === value ? null : <Fragment key={label}>{renderPart(label, value, prev ?? null, '₽/мес')}</Fragment>;
});

/** Сменились только проживание или проезд — оклад, премия, вид оплаты и договор те же. */
const isCompensationOnly = (change: ISalaryChange): boolean => change.prev_calc_type === change.calc_type
  && change.prev_amount === change.amount && change.prev_bonus === change.bonus
  && (change.prev_contract_type ?? null) === (change.contract_type ?? null)
  && ((change.prev_housing ?? null) !== (change.housing ?? null) || (change.prev_travel ?? null) !== (change.travel ?? null));

/**
 * Строка составляющей: «премия — → 61 900,00 ₽/мес». Без изменения — одно значение приглушённо;
 * prev === undefined — сравнивать не с чем (первое назначение), значение выделено.
 */
const renderPart = (label: string, value: string | null, prev: string | null | undefined, unit: string) => {
  const money = formatPayrollMoney(value) ?? '—';
  if (prev === undefined || prev === value) {
    return (
      <div className={styles.amounts}>
        <span className={prev === undefined ? styles.amount : styles.prevAmount}>{label} {money} {unit}</span>
      </div>
    );
  }
  return (
    <div className={styles.amounts}>
      <span className={styles.prevAmount}>{label} {formatPayrollMoney(prev) ?? '—'}</span>
      <span className={styles.prevAmount} aria-hidden="true">→</span>
      <span className={styles.amount}>{money} {unit}</span>
    </div>
  );
};

/**
 * Оклад / ставка: с премией — раскладка «оклад», «премия», «итого», чтобы перенос суммы из оклада
 * в премию читался как перераспределение, а не снижение; без премии — «было → стало», как раньше.
 */
const renderSalaryChange = (change: ISalaryChange & { kind: 'salary' }) => {
  const isFirst = change.prev_calc_type === null;
  const calcChanged = change.prev_calc_type !== null && change.prev_calc_type !== change.calc_type;
  // Договор (миграция 352): первая запись — только ГПХ (трудовой по умолчанию не подписываем), дальше — смена.
  const contract = change.contract_type ?? 'labor';
  const prevContract = change.prev_contract_type ?? null;
  const contractChanged = prevContract !== null && prevContract !== contract;
  // Сменились только проживание или проезд: без «было → стало» оклада и «итого без изменений».
  if (!isFirst && isCompensationOnly(change)) {
    return (
      <li key={`salary-${change.effective_from}`} className={styles.item}>
        <div className={styles.itemHead}>
          <span className={styles.itemSecondary}>{formatPeriod(change)}</span>
        </div>
        {renderCompensations(change, false)}
        <div className={styles.itemMeta}>{formatAuthor(change)}</div>
      </li>
    );
  }
  const contractNote = contractChanged
    ? `Смена договора: ${CONTRACT_TYPE_LABELS[prevContract]} → ${CONTRACT_TYPE_LABELS[contract]}`
    : isFirst && contract === 'gph' ? `Договор: ${CONTRACT_TYPE_LABELS.gph}` : null;
  // Сменился только договор — оклад тот же: без «было → стало» и «итого без изменений».
  if (contractChanged && !calcChanged && change.prev_amount === change.amount
    && change.prev_bonus === change.bonus) {
    return (
      <li key={`salary-${change.effective_from}`} className={styles.item}>
        <div className={styles.itemHead}>
          <span className={styles.itemSecondary}>{formatPeriod(change)}</span>
        </div>
        {renderCompensations(change, false)}
        <div className={styles.itemMeta}>{contractNote}</div>
        <div className={styles.itemMeta}>{formatAuthor(change)}</div>
      </li>
    );
  }
  const hasBonus = Boolean(change.bonus ?? change.prev_bonus);
  const delta = formatDelta(change);
  const totalUnchanged = change.total !== null && change.diff !== null && isZeroDiff(change.diff);
  const amountChange = change.prev_amount !== null && change.prev_calc_type !== null ? (
    <div className={styles.amounts}>
      <span className={styles.prevAmount}>было {formatAmount(change.prev_amount, change.prev_calc_type)}</span>
      <span className={styles.prevAmount} aria-hidden="true">→</span>
      <span className={styles.amount}>стало {formatAmount(change.amount, change.calc_type)}</span>
    </div>
  ) : (
    <div className={styles.amounts}>
      <span className={styles.amount}>назначено {formatAmount(change.amount, change.calc_type)}</span>
    </div>
  );
  return (
    <li key={`salary-${change.effective_from}`} className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.itemSecondary}>{formatPeriod(change)}</span>
        {delta && <span className={delta.isDown ? styles.deltaDown : styles.deltaUp}>{delta.text}</span>}
        {totalUnchanged && <span className={styles.itemSecondary}>итого без изменений</span>}
      </div>
      {hasBonus ? (
        <>
          {calcChanged
            ? amountChange
            : renderPart(
              AMOUNT_LABEL[change.calc_type],
              change.amount,
              isFirst ? undefined : change.prev_amount,
              UNIT[change.calc_type],
            )}
          {renderPart('премия', change.bonus, isFirst ? undefined : change.prev_bonus, '₽/мес')}
          {change.total !== null && renderPart('итого', change.total, change.prev_total ?? undefined, '₽/мес')}
        </>
      ) : amountChange}
      {renderCompensations(change, isFirst)}
      {calcChanged && change.prev_calc_type !== null && (
        <div className={styles.itemMeta}>
          Смена вида оплаты: {CALC_TYPE_LABELS[change.prev_calc_type]} → {CALC_TYPE_LABELS[change.calc_type]}
        </div>
      )}
      {contractNote && <div className={styles.itemMeta}>{contractNote}</div>}
      <div className={styles.itemMeta}>{formatAuthor(change)}</div>
    </li>
  );
};

/**
 * «История изменений» — раскрываемый блок, свёрнут по умолчанию. Оклад / ставка (с проживанием и проездом),
 * плановая доплата, плановые удержания и записи аудита (разовые доплаты, удержания, «Без проезда», «Без переработки»,
 * «Расчёты по дням», блокировка премии, проживание, КТУ, исправленные условия) одним журналом, по времени изменения
 * (новые сверху), по 20 записей.
 * Было → стало; разница — только при том же виде оплаты (оклад со ставкой не сравнить).
 * Пустая история — не то же самое, что отсутствие условий: пишем нейтрально.
 */
export const SalaryHistorySection: FC<ISalaryHistorySectionProps> = ({ employeeId }) => {
  const historyQuery = useQuery({
    // Под префиксом 'payroll-terms': сохранение условий сбрасывает и эту историю.
    queryKey: ['payroll-terms', 'terms-changes', employeeId],
    queryFn: ({ signal }) => payrollService.getTermsChanges(employeeId, signal),
    staleTime: 30_000,
  });
  // Тоже под 'payroll-terms': правка плановых удержаний (invalidateDeductionQueries) сбрасывает его.
  const deductionQuery = useQuery({
    queryKey: ['payroll-terms', 'planned-deduction-changes', employeeId],
    queryFn: ({ signal }) => payrollService.getEmployeePlannedDeductionChanges(employeeId, signal),
    staleTime: 30_000,
  });
  // Тоже под 'payroll-terms': сохранение условий пишет исправление в аудит. Ошибка аудита журнал не роняет.
  const auditQuery = useQuery({
    queryKey: ['payroll-terms', 'audit-changes', employeeId],
    queryFn: ({ signal }) => payrollService.getEmployeeAuditChanges(employeeId, signal),
    staleTime: 30_000,
  });
  const data = useMemo(
    () => mergeHistory(historyQuery.data, deductionQuery.data, auditQuery.isError ? [] : auditQuery.data),
    [historyQuery.data, deductionQuery.data, auditQuery.data, auditQuery.isError],
  );
  const [visible, setVisible] = useState(HISTORY_PAGE);
  const isPending = historyQuery.isPending || deductionQuery.isPending || (auditQuery.isPending && !auditQuery.isError);
  const isError = historyQuery.isError || deductionQuery.isError;
  const refetch = () => {
    if (historyQuery.isError) void historyQuery.refetch();
    if (deductionQuery.isError) void deductionQuery.refetch();
  };

  let meta: string;
  if (isError) meta = 'не удалось загрузить';
  else if (isPending) meta = 'загрузка…';
  else meta = data && data.length > 0 ? `записей: ${data.length}` : 'изменений нет';

  return (
    <details className={styles.disclosure}>
      <summary className={styles.summary}>
        <span className={styles.summaryHead}>
          <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          <span className={styles.summaryTitle}>История изменений</span>
        </span>
        <span className={isError ? `${styles.summaryMeta} ${styles.summaryMetaError}` : styles.summaryMeta}>
          {meta}
        </span>
      </summary>

      <div className={styles.content}>
        {isPending && !isError && <p className={styles.state}>Загрузка…</p>}
        {isError && (
          <div className={styles.stateError}>
            <span>Не удалось загрузить историю</span>
            <button type="button" className={styles.retryButton} onClick={refetch}>
              Повторить
            </button>
          </div>
        )}

        {data && data.length === 0 && <p className={styles.state}>Изменений пока нет.</p>}

        {data && data.length > 0 && (
          <ul className={styles.list}>
            {data.slice(0, visible).map(entry => {
              if (entry.source === 'deduction') return <PlannedDeductionChangeItem key={entry.key} change={entry.change} />;
              if (entry.source === 'audit') return <PayrollAuditChangeItem key={entry.key} change={entry.change} />;
              const { change } = entry;
              return change.kind === 'supplement' ? renderSupplementChange(change) : renderSalaryChange(change);
            })}
          </ul>
        )}
        {data && data.length > visible && (
          <button type="button" className={styles.moreButton} onClick={() => setVisible(count => count + HISTORY_PAGE)}>
            Показать ещё ({data.length - visible})
          </button>
        )}
      </div>
    </details>
  );
};
