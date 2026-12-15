import { useMemo, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { SETTLEMENT_KEYS } from '../../hooks/usePayrollSettlements';
import {
  newOperationId,
  payrollSettlementsService,
  type IDecisionItem,
  type IDecisionResult,
  type ISettlementCheck,
  type SettlementDecision,
} from '../../services/payrollSettlementsService';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { monthName, monthShort } from '../../utils/payrollSettlement';
import { recalcReasonsText } from '../../utils/payrollSettlementLabels';
import styles from './PayrollSettlements.module.css';

/** Как RECALC_MAX_ROWS сервера. */
const CHUNK = 100;

interface IProps {
  canEdit: boolean;
  /** Месяц регистрации (текущий, МСК): с него можно назначать месяц выплаты. */
  registrationMonth: string;
  onChanged: () => void;
}

const keyOf = (check: ISettlementCheck): string => `${check.employee_id}|${check.month}|${check.kind}`;
const cents = (amount: string): number => Math.round(Number(amount) * 100);
/** Влияние на сальдо: перерасчёт +Δ, изменение выплат −Δ (выплатили меньше — долг больше). */
const effectCents = (check: ISettlementCheck): number => (check.kind === 'recalc' ? cents(check.delta) : -cents(check.delta));
const money = (value: number): string => `${value > 0 ? '+' : ''}${formatPaidAmount(value / 100)}`;
const nextMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
};
const errorText = (err: unknown): string => (err instanceof ApiError ? err.message : 'Не удалось связаться с ФОТ');

const DECISION_LABELS: Record<SettlementDecision, string> = {
  post: 'Проведено',
  ack: 'Отмечено «Уже учтено в 1С»',
  dismiss: 'Отмечено «Не учитывать»',
};

/**
 * «Перерасчёты» → «Ожидают»: различия закреплённых месяцев с живым расчётом (ночная проверка и «Проверить»). Ничего не
 * проводится само: «Провести» — в сальдо (плюс — долгом к выплате в выбранном месяце, минус — переплатой, переносится
 * только с галкой), «Уже учтено в 1С» — новая редакция без движения сальдо, «Не учитывать» — с причиной (всплывёт снова,
 * если сумма изменится).
 */
export const PayrollRecalcChecksTab: FC<IProps> = ({ canEdit, registrationMonth, onChanged }) => {
  const [state, setState] = useState<'pending' | 'dismissed'>('pending');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [payableMonth, setPayableMonth] = useState(registrationMonth);
  const [carryMinus, setCarryMinus] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const query = useQuery({
    queryKey: SETTLEMENT_KEYS.checks(state),
    queryFn: () => payrollSettlementsService.checks(state),
    staleTime: 0,
  });
  const checks = useMemo(() => query.data ?? [], [query.data]);
  const chosen = checks.filter(check => selected.has(keyOf(check)));
  const chosenTotal = chosen.reduce((sum, check) => sum + effectCents(check), 0);
  const payableOptions = [registrationMonth, nextMonth(registrationMonth), nextMonth(nextMonth(registrationMonth))];
  const allSelected = checks.length > 0 && chosen.length === checks.length;

  const toggle = (check: ISettlementCheck): void => {
    const key = keyOf(check);
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const decide = async (decision: SettlementDecision): Promise<void> => {
    if (decision === 'dismiss' && reason.trim() === '') {
      setMessage({ text: 'Напишите, почему не учитывать', error: true });
      return;
    }
    const items: IDecisionItem[] = chosen.map(check => ({
      employee_id: check.employee_id,
      month: check.month,
      kind: check.kind,
      live_hash: check.live_hash,
      delta: check.delta,
      payable_month: decision === 'post' && effectCents(check) > 0 ? payableMonth : null,
      carry: decision === 'post' && effectCents(check) < 0 ? carryMinus : undefined,
      reason: decision === 'dismiss' ? reason.trim() : null,
    }));
    setBusy(true);
    setMessage(null);
    const result: IDecisionResult = { done: [], refused: [] };
    let error: string | null = null;
    for (let index = 0; index < items.length; index += CHUNK) {
      try {
        const part = await payrollSettlementsService.decide(decision, newOperationId(), items.slice(index, index + CHUNK));
        result.done.push(...part.done);
        result.refused.push(...part.refused);
      } catch (err) {
        error = errorText(err);
        break;
      }
    }
    const names = new Map(checks.map(check => [check.employee_id, check.full_name ?? `ID ${check.employee_id}`]));
    const refused = result.refused.map(item => `${names.get(item.employee_id)} (${monthShort(item.month)}): ${item.error}`);
    setMessage({
      text: [`${DECISION_LABELS[decision]}: ${result.done.length}`, ...refused, ...(error ? [error] : [])].join('\n'),
      error: refused.length > 0 || error !== null,
    });
    setSelected(new Set());
    setReason('');
    setBusy(false);
    if (result.done.length > 0) onChanged();
    void query.refetch();
  };

  const runChecks = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await payrollSettlementsService.runChecks({});
      setMessage({
        text: `Проверено ${result.checked}: ожидают ${result.pending}, снято ${result.cleared}`,
        error: false,
      });
      onChanged();
      void query.refetch();
    } catch (err) {
      setMessage({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  const hasPlus = chosen.some(check => effectCents(check) > 0);
  const hasMinus = chosen.some(check => effectCents(check) < 0);

  return (
    <div className={styles.pane}>
      <div className={styles.toolbar}>
        <select
          className={styles.select}
          value={state}
          aria-label="Какие различия показать"
          onChange={event => { setState(event.target.value as 'pending' | 'dismissed'); setSelected(new Set()); }}
        >
          <option value="pending">Ожидают решения</option>
          <option value="dismissed">Не учитываются</option>
        </select>
        {canEdit && (
          <button type="button" className={styles.button} disabled={busy} onClick={() => { void runChecks(); }}>
            Проверить сейчас
          </button>
        )}
      </div>
      <p className={styles.note}>
        Закреплённый месяц сравнивается с расчётом по нынешним табелю, условиям и ведомостям каждую ночь. «Разница» —
        как изменится сальдо: плюс — долг сотруднику, минус — переплата.
      </p>
      {canEdit && state === 'pending' && chosen.length > 0 && (
        <div className={styles.toolbar}>
          <span className={styles.note}>Выбрано {chosen.length}, разница {money(chosenTotal)}</span>
          {hasPlus && (
            <label className={styles.check}>
              Плюс выплатить в
              <select className={styles.select} value={payableMonth} onChange={event => setPayableMonth(event.target.value)}>
                {payableOptions.map(month => <option key={month} value={month}>{monthName(month)}</option>)}
              </select>
            </label>
          )}
          {hasMinus && (
            <label className={styles.check} title="Без галки переплата остаётся в сальдо и сама не удерживается">
              <input type="checkbox" checked={carryMinus} onChange={event => setCarryMinus(event.target.checked)} />
              минус зачесть в следующий остаток (не ниже 0)
            </label>
          )}
          <button type="button" className={`${styles.button} ${styles.buttonPrimary}`} disabled={busy} onClick={() => { void decide('post'); }}>
            Провести
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy}
            title="1С уже начислила по-новому: «Сумма» обновится, сальдо не изменится"
            onClick={() => { void decide('ack'); }}
          >
            Уже учтено в 1С
          </button>
          <input
            className={styles.reasonInput}
            value={reason}
            maxLength={500}
            placeholder="Почему не учитывать"
            aria-label="Почему не учитывать"
            onChange={event => setReason(event.target.value)}
          />
          <button type="button" className={styles.button} disabled={busy} onClick={() => { void decide('dismiss'); }}>
            Не учитывать
          </button>
        </div>
      )}
      {message && <p className={message.error ? styles.error : styles.note} role="status">{message.text}</p>}
      {query.isError && <p className={styles.error}>Не удалось загрузить различия</p>}
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              {canEdit && state === 'pending' && (
                <th className={styles.selectCell}>
                  <input
                    type="checkbox"
                    aria-label="Выбрать все"
                    checked={allSelected}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(checks.map(keyOf)))}
                  />
                </th>
              )}
              <th>Сотрудник</th>
              <th>Месяц</th>
              <th>Что</th>
              <th className={styles.num}>Было</th>
              <th className={styles.num}>Стало</th>
              <th className={styles.num}>Разница</th>
              <th>Основание</th>
              {state === 'dismissed' && <th>Почему не учитывается</th>}
            </tr>
          </thead>
          <tbody>
            {query.isPending && <tr><td colSpan={9} className={styles.muted}>Загрузка…</td></tr>}
            {!query.isPending && checks.length === 0 && (
              <tr><td colSpan={9} className={styles.muted}>{state === 'pending' ? 'Различий нет' : 'Пусто'}</td></tr>
            )}
            {checks.map(check => {
              const effect = effectCents(check);
              return (
                <tr key={keyOf(check)}>
                  {canEdit && state === 'pending' && (
                    <td className={styles.selectCell}>
                      <input
                        type="checkbox"
                        aria-label={`Выбрать: ${check.full_name ?? check.employee_id}, ${monthShort(check.month)}`}
                        checked={selected.has(keyOf(check))}
                        onChange={() => toggle(check)}
                      />
                    </td>
                  )}
                  <td>{check.full_name ?? `ID ${check.employee_id}`}</td>
                  <td>{monthShort(check.month)}</td>
                  <td>{check.kind === 'recalc' ? '«Сумма»' : 'Выплаты 1С'}</td>
                  <td className={styles.num}>{formatPaidAmount(Number(check.base_amount))}</td>
                  <td className={styles.num}>{formatPaidAmount(Number(check.live_amount))}</td>
                  <td className={`${styles.num} ${effect > 0 ? styles.plus : styles.minus}`}>{money(effect)}</td>
                  <td>{recalcReasonsText(check.reasons)}</td>
                  {state === 'dismissed' && (
                    <td>
                      {check.dismissed_reason ?? '—'}
                      {check.dismissed_by_name && <span className={styles.sub}>{check.dismissed_by_name}</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
