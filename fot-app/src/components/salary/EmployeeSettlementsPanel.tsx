import { Fragment, useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { SETTLEMENT_KEYS, useInvalidateSettlements, useSettlementCapability } from '../../hooks/usePayrollSettlements';
import {
  newOperationId,
  payrollSettlementsService,
  type ISettlementHistory,
  type ISettlementHistoryMonth,
  type ISettlementMovement,
} from '../../services/payrollSettlementsService';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { monthName, monthShort } from '../../utils/payrollSettlement';
import { MOVEMENT_KIND_LABELS, recalcReasonsText, VERSION_KIND_LABELS } from '../../utils/payrollSettlementLabels';
import styles from './PayrollSettlements.module.css';

/** Отменить можно проведение, «Уже учтено в 1С» и зачёт (REVERSIBLE сервера). */
const REVERSIBLE = new Set(['recalc_post', 'recalc_ack', 'allocate']);

const cents = (amount: string | null): number => (amount === null ? 0 : Math.round(Number(amount) * 100));
const money = (amount: string | null): string => (amount === null ? '—' : formatPaidAmount(Number(amount)));
const signedCents = (value: number): string => `${value > 0 ? '+' : ''}${formatPaidAmount(value / 100)}`;
/** Дата по часам браузера (МСК у пользователей): ISO с сервера — в UTC, ночью дата съехала бы на день. */
const dateText = (iso: string): string => new Date(iso).toLocaleDateString('ru-RU');
const errorText = (err: unknown): string => (err instanceof ApiError ? err.message : 'Не удалось связаться с ФОТ');
const nextMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
};

/** Сальдо: долг и переплата раздельно; оба 0 — «—». label — подпись строки на узком экране. */
const BalanceCell: FC<{ value: { debt: string; overpay: string }; label: string }> = ({ value, label }) => (
  <td className={styles.num} data-label={label}>
    {cents(value.debt) === 0 && cents(value.overpay) === 0 && <span className={styles.muted}>—</span>}
    {cents(value.debt) > 0 && <span className={`${styles.sub} ${styles.plus}`}>+{money(value.debt)} долг</span>}
    {cents(value.overpay) > 0 && <span className={`${styles.sub} ${styles.minus}`}>−{money(value.overpay)} переплата</span>}
  </td>
);

const statusText = (month: ISettlementHistoryMonth): string => {
  if (!month.fixed_at) return 'не закреплён';
  const parts = [`закреплён ${dateText(month.fixed_at)}`];
  const position = cents(month.position);
  if (position > 0) parts.push(month.payable_month ? `долг → ${monthShort(month.payable_month)}` : 'долг без месяца выплаты');
  if (position < 0) parts.push(cents(month.carry) > 0 ? `минус → ${month.payable_month ? monthShort(month.payable_month) : 'дальше'}` : 'переплата не переносится');
  return parts.join(' · ');
};

/** Операции, все движения которых уже отменены. */
const reversedOperations = (movements: readonly ISettlementMovement[]): Set<string> => {
  const reversedIds = new Set(movements.map(movement => movement.reverses_id).filter((id): id is number => id !== null));
  const byOperation = new Map<string, ISettlementMovement[]>();
  for (const movement of movements) {
    if (movement.kind === 'reversal') continue;
    byOperation.set(movement.operation_id, [...(byOperation.get(movement.operation_id) ?? []), movement]);
  }
  return new Set([...byOperation].filter(([, items]) => items.every(item => reversedIds.has(item.id))).map(([id]) => id));
};

/**
 * Карточка → «Взаиморасчёты» (миграция 416): по месяцам сальдо на начало → начислено (первая редакция), перерасчёты,
 * выплаты 1С, зачёты → сальдо на конец; клик по месяцу — редакции с основаниями, движения и решения. С ключом
 * «Взаиморасчёты»: месяц выплаты долга, перенос минуса, «Отменить» проведения или зачёта (пока месяц не закреплён).
 */
export const EmployeeSettlementsPanel: FC<{ employeeId: number }> = ({ employeeId }) => {
  const capability = useSettlementCapability();
  const canEdit = capability.data?.can_edit === true;
  const history = useQuery({
    queryKey: SETTLEMENT_KEYS.history(employeeId),
    queryFn: ({ signal }) => payrollSettlementsService.history(employeeId, signal),
    enabled: capability.data?.can_view === true,
    staleTime: 0,
  });
  const invalidate = useInvalidateSettlements();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const data: ISettlementHistory | undefined = history.data;
  const reversed = useMemo(() => reversedOperations(data?.movements ?? []), [data]);

  const run = async (work: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      setMessage({ text: done, error: false });
      invalidate();
    } catch (err) {
      setMessage({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  if (capability.data && !capability.data.can_view) return <p className={styles.note}>Нет доступа к взаиморасчётам.</p>;
  if (history.isPending) return <p className={styles.note}>Загрузка…</p>;
  if (history.isError || !data) return <p className={styles.error}>Не удалось загрузить взаиморасчёты</p>;
  if (data.months.length === 0) {
    return (
      <div className={styles.pane}>
        <p className={styles.note}>Месяцы сотрудника не закреплены — взаиморасчёты не ведутся, «Остаток» считается вживую.</p>
      </div>
    );
  }

  const toggle = (month: string): void => setOpen(prev => {
    const next = new Set(prev);
    if (next.has(month)) next.delete(month);
    else next.add(month);
    return next;
  });
  const months = [...data.months].reverse();

  return (
    <div className={`${styles.pane} ${styles.historyPane}`}>
      <p className={styles.note}>
        Сальдо: плюс — долг перед сотрудником, минус — переплата (сама не удерживается). Перерасчёт, проведённый в месяце,
        виден в этом месяце; прошлые сальдо не переписываются. Действия регистрируются в {monthName(data.registration_month)}.
      </p>
      {message && <p className={message.error ? styles.error : styles.note} role="status">{message.text}</p>}
      <div className={`${styles.tableWrap} ${styles.historyWrap}`}>
        <table className={`${styles.table} ${styles.historyTable}`}>
          <thead>
            <tr>
              <th>Месяц</th>
              <th className={styles.num}>Сальдо на начало</th>
              <th className={styles.num}>Начислено</th>
              <th className={styles.num}>Перерасчёт</th>
              <th className={styles.num}>Выплачено 1С</th>
              <th className={styles.num}>Зачёты и решения</th>
              <th className={styles.num}>Сальдо на конец</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            {months.map(month => {
              const expanded = open.has(month.month);
              const versions = data.versions.filter(version => version.month === month.month);
              const movements = data.movements.filter(movement => movement.ref_month === month.month || movement.registered_month === month.month);
              const checks = data.checks.filter(check => check.month === month.month && check.state === 'pending');
              const position = cents(month.position);
              const operationsShown = new Set<string>();
              return (
                <Fragment key={month.month}>
                  <tr className={styles.monthRow}>
                    <td>
                      <button type="button" className={styles.linkButton} aria-expanded={expanded} onClick={() => toggle(month.month)}>
                        {expanded ? '▾' : '▸'} {monthShort(month.month)}
                      </button>
                    </td>
                    <BalanceCell value={month.opening} label="Сальдо на начало" />
                    <td className={styles.num} data-label="Начислено">{money(month.accrued)}</td>
                    <td className={styles.num} data-label="Перерасчёт">{cents(month.recalc) === 0 ? '—' : signedCents(cents(month.recalc))}</td>
                    <td className={styles.num} data-label="Выплачено 1С">{cents(month.paid) === 0 ? '—' : money(month.paid)}</td>
                    <td className={styles.num} data-label="Зачёты и решения">{cents(month.other) === 0 ? '—' : signedCents(cents(month.other))}</td>
                    <BalanceCell value={month.closing} label="Сальдо на конец" />
                    <td data-label="Статус">
                      {statusText(month)}
                      {checks.length > 0 && <span className={styles.sub}>ожидает перерасчёта: {checks.length}</span>}
                      {month.approved && <span className={styles.sub}>«К выплате» {money(month.approved)}</span>}
                      {month.exported && <span className={styles.sub}>1С взяла {money(month.exported)}</span>}
                    </td>
                  </tr>
                  {expanded && (
                    <tr className={styles.detailRow}>
                      <td colSpan={8} className={styles.detail}>
                        {versions.length > 0 && <strong>Редакции расчёта</strong>}
                        <ul>
                          {versions.map(version => (
                            <li key={version.id}>
                              ред. {version.revision} · {version.label ?? VERSION_KIND_LABELS[version.kind] ?? version.kind} · «Сумма» {money(version.net)}
                              {version.reasons.length > 0 && ` · ${recalcReasonsText(version.reasons)}`}
                              {` · ${version.created_by_name ?? 'система'}, ${dateText(version.created_at)}`}
                            </li>
                          ))}
                        </ul>
                        {movements.length > 0 && <strong>Движения</strong>}
                        <ul>
                          {movements.map(movement => {
                            const operation = movement.operation_id;
                            const canReverse = canEdit && movement.kind !== 'reversal' && !reversed.has(operation)
                              && REVERSIBLE.has(data.operation_kinds[operation] ?? '') && !operationsShown.has(operation);
                            if (canReverse) operationsShown.add(operation);
                            return (
                              <li key={movement.id}>
                                {MOVEMENT_KIND_LABELS[movement.kind] ?? movement.kind} · за {monthShort(movement.ref_month)}
                                {movement.registered_month !== movement.ref_month && `, в ${monthShort(movement.registered_month)}`}
                                {` · ${signedCents(movement.amount)} · ${movement.created_by_name ?? 'система'}, ${dateText(movement.created_at)}`}
                                {reversed.has(operation) && movement.kind !== 'reversal' && <span className={styles.muted}> · отменено</span>}
                                {canReverse && (
                                  <button
                                    type="button"
                                    className={styles.linkButton}
                                    disabled={busy}
                                    onClick={() => { void run(() => payrollSettlementsService.reverse({
                                      employee_id: employeeId, original_operation_id: operation, operation_id: newOperationId(),
                                    }), 'Отменено'); }}
                                  >
                                    Отменить
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                        {checks.map(check => (
                          <p key={check.kind} className={styles.warn}>
                            Ожидает: {check.kind === 'recalc' ? '«Сумма»' : 'выплаты 1С'} {money(check.base_amount)} → {money(check.live_amount)}
                            {` (${recalcReasonsText(check.reasons)}) — окно «Перерасчёты» на «Расчётах»`}
                          </p>
                        ))}
                        {canEdit && month.fixed_at && position > 0 && (
                          <div className={styles.toolbar}>
                            <span className={styles.note}>
                              Долг {money(month.position)} — месяц выплаты: {month.payable_month ? monthName(month.payable_month) : 'не назначен'}
                            </span>
                            <select
                              className={styles.select}
                              aria-label="Новый месяц выплаты"
                              disabled={busy}
                              value=""
                              onChange={event => {
                                const payable = event.target.value;
                                if (!payable) return;
                                void run(() => payrollSettlementsService.reassign({
                                  employee_id: employeeId, ref_month: month.month, payable_month: payable, operation_id: newOperationId(),
                                }), `Долг ${monthShort(month.month)} — к выплате в ${monthName(payable)}`);
                              }}
                            >
                              <option value="">Перенести в…</option>
                              {[data.registration_month, nextMonth(data.registration_month)]
                                .filter(item => item !== month.payable_month)
                                .map(item => <option key={item} value={item}>{monthName(item)}</option>)}
                            </select>
                          </div>
                        )}
                        {canEdit && month.fixed_at && position < 0 && (
                          <label className={styles.check} title={month.carry_reason ?? undefined}>
                            <input
                              type="checkbox"
                              checked={cents(month.carry) > 0}
                              disabled={busy}
                              onChange={event => {
                                const carry = event.target.checked;
                                void run(() => payrollSettlementsService.carry({
                                  employee_id: employeeId, ref_month: month.month, carry, operation_id: newOperationId(),
                                }), carry ? 'Минус будет зачтён в следующий остаток' : 'Перенос минуса снят');
                              }}
                            />
                            Переплату {money(String(-position / 100))} зачесть в следующий остаток (не ниже 0)
                            {month.carry_reason && <span className={styles.sub}>{month.carry_reason}</span>}
                          </label>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
