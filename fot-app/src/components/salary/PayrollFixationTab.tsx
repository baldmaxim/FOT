import { useMemo, useState, type FC } from 'react';

import { ApiError } from '../../api/client';
import {
  newOperationId,
  payrollSettlementsService,
  type IFixItem,
  type IFixPreviewRow,
} from '../../services/payrollSettlementsService';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { monthName, monthShort } from '../../utils/payrollSettlement';
import { fixationBlocksText } from '../../utils/payrollSettlementLabels';
import styles from './PayrollSettlements.module.css';

/** Как FIX_MAX_ROWS сервера: столько строк за один предпросмотр и одно закрепление. */
const CHUNK = 200;

interface IProps {
  canEdit: boolean;
  startMonth: string;
  /** Текущий месяц (МСК): закрепить можно только прошедшие. */
  currentMonth: string;
  onChanged: () => void;
}

interface IRowChoice {
  selected: boolean;
  /** Перенести остаток в следующий месяц: плюс — долгом, минус — зачётом (не ниже 0). */
  carry: boolean;
  /** Зачесть выплату сверх расчёта в долги прошлых месяцев. */
  allocate: boolean;
}

const cents = (amount: string | null): number => (amount === null ? 0 : Math.round(Number(amount) * 100));
const money = (amount: string | null): string => (amount === null ? '—' : formatPaidAmount(Number(amount)));
const errorText = (err: unknown): string => (err instanceof ApiError ? err.message : 'Не удалось связаться с ФОТ');

const prevMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 1 ? `${year - 1}-12` : `${year}-${String(mon - 1).padStart(2, '0')}`;
};

/** Прошедшие месяцы от начала учёта, свежие сверху. */
const fixableMonths = (start: string, current: string): string[] => {
  const months: string[] = [];
  for (let month = prevMonth(current); month >= start; month = prevMonth(month)) months.push(month);
  return months;
};

const defaultChoice = (row: IFixPreviewRow): IRowChoice => {
  const position = cents(row.position);
  return {
    selected: row.status === 'ready',
    // Плюс по умолчанию переносится долгом (иначе сотрудник его теряет), минус — по правилу «чистых выплат».
    carry: position > 0 ? true : position < 0 ? row.carry_default === true : false,
    allocate: false,
  };
};

type Group = 'zero' | 'remainder' | 'blocked' | 'fixed';
const GROUP_LABELS: Record<Group, string> = {
  remainder: 'Готовы, остаток ≠ 0 — решите по каждому',
  zero: 'Готовы, остаток 0,00',
  blocked: 'Не готовы',
  fixed: 'Уже закреплены',
};
const groupOf = (row: IFixPreviewRow): Group => {
  if (row.status === 'fixed') return 'fixed';
  if (row.status === 'blocked') return 'blocked';
  return cents(row.position) === 0 ? 'zero' : 'remainder';
};

/**
 * «Перерасчёты» → «Закрепление месяца»: «Сумма» и выплаты прошедшего месяца фиксируются, дальше правки задним числом
 * становятся перерасчётом («Ожидают»), а не молча меняют месяц. Сначала предпросмотр (тяжёлый расчёт — по кнопке), затем
 * «Закрепить» выбранных. Остаток ≠ 0: плюс — перенести долгом в следующий месяц или нет, минус — зачесть в следующий
 * остаток (не ниже 0) или оставить переплатой в сальдо.
 */
export const PayrollFixationTab: FC<IProps> = ({ canEdit, startMonth, currentMonth, onChanged }) => {
  const months = useMemo(() => fixableMonths(startMonth, currentMonth), [startMonth, currentMonth]);
  const [month, setMonth] = useState(months[0] ?? '');
  const [rows, setRows] = useState<IFixPreviewRow[]>([]);
  const [nextAfter, setNextAfter] = useState<number | null | undefined>(undefined);
  const [choices, setChoices] = useState<ReadonlyMap<number, IRowChoice>>(new Map());
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const load = async (afterId: number | null): Promise<void> => {
    setBusy(true);
    setMessage(null);
    setConfirming(false);
    try {
      const preview = await payrollSettlementsService.fixPreview(month, afterId);
      const merged = afterId === null ? preview.rows : [...rows, ...preview.rows];
      setRows(merged);
      setNextAfter(preview.next_after_id);
      setChoices(prev => {
        const next = new Map(afterId === null ? [] : prev);
        for (const row of preview.rows) next.set(row.employee_id, defaultChoice(row));
        return next;
      });
    } catch (err) {
      setMessage({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
    }
  };

  const update = (employeeId: number, patch: Partial<IRowChoice>): void => {
    setConfirming(false);
    setChoices(prev => {
      const current = prev.get(employeeId);
      if (!current) return prev;
      const next = new Map(prev);
      next.set(employeeId, { ...current, ...patch });
      return next;
    });
  };

  const ready = rows.filter(row => row.status === 'ready' && row.fix_hash !== null);
  const chosen = ready.filter(row => choices.get(row.employee_id)?.selected);

  const fix = async (): Promise<void> => {
    const items: IFixItem[] = chosen.map(row => {
      const choice = choices.get(row.employee_id) ?? defaultChoice(row);
      return {
        employee_id: row.employee_id,
        fix_hash: row.fix_hash ?? '',
        carry: choice.carry,
        allocate: cents(row.allocatable) > 0 && choice.allocate,
      };
    });
    setBusy(true);
    setConfirming(false);
    const names = new Map(rows.map(row => [row.employee_id, row.full_name ?? `ID ${row.employee_id}`]));
    let fixed = 0;
    const refused: string[] = [];
    let error: string | null = null;
    for (let index = 0; index < items.length; index += CHUNK) {
      try {
        const result = await payrollSettlementsService.fix(month, newOperationId(), items.slice(index, index + CHUNK));
        fixed += result.fixed.length;
        refused.push(...result.refused.map(item => `${names.get(item.employee_id)}: ${item.error}`));
      } catch (err) {
        error = errorText(err);
        break;
      }
    }
    setBusy(false);
    if (fixed > 0) onChanged();
    await load(null);
    setMessage({
      text: [`Закреплено: ${fixed}`, ...refused, ...(error ? [error] : [])].join('\n'),
      error: refused.length > 0 || error !== null,
    });
  };

  const grouped = (['remainder', 'zero', 'blocked', 'fixed'] as const)
    .map(group => ({ group, items: rows.filter(row => groupOf(row) === group) }))
    .filter(entry => entry.items.length > 0);

  if (months.length === 0) return <div className={styles.pane}><p className={styles.note}>Закреплять пока нечего.</p></div>;

  return (
    <div className={styles.pane}>
      <div className={styles.toolbar}>
        <select
          className={styles.select}
          value={month}
          aria-label="Месяц"
          onChange={event => { setMonth(event.target.value); setRows([]); setNextAfter(undefined); setMessage(null); }}
        >
          {months.map(item => <option key={item} value={item}>{monthName(item)}</option>)}
        </select>
        <button type="button" className={styles.button} disabled={busy || !canEdit} onClick={() => { void load(null); }}>
          {busy && rows.length === 0 ? 'Считаем…' : 'Показать'}
        </button>
        {nextAfter !== null && nextAfter !== undefined && (
          <button type="button" className={styles.button} disabled={busy} onClick={() => { void load(nextAfter); }}>
            Показать ещё
          </button>
        )}
        {canEdit && chosen.length > 0 && (confirming ? (
          <>
            <span className={styles.warn}>Закрепить {chosen.length} чел. за {monthName(month)}?</span>
            <button type="button" className={`${styles.button} ${styles.buttonPrimary}`} disabled={busy} onClick={() => { void fix(); }}>
              Да, закрепить
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={() => setConfirming(false)}>Отмена</button>
          </>
        ) : (
          <button type="button" className={`${styles.button} ${styles.buttonPrimary}`} disabled={busy} onClick={() => setConfirming(true)}>
            Закрепить ({chosen.length})
          </button>
        ))}
      </div>
      <p className={styles.note}>
        Закреплённый месяц больше не меняется молча: правки задним числом появятся во вкладке «Ожидают». Готовы — табель
        закрыт, расчёт полный, выплаты 1С окончательные. Отменить закрепление нельзя.
      </p>
      {!canEdit && <p className={styles.warn}>Закреплять может только бухгалтер с доступом «Взаиморасчёты».</p>}
      {message && <p className={message.error ? styles.error : styles.note} role="status">{message.text}</p>}
      {rows.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.selectCell} aria-label="Закрепить" />
                <th>Сотрудник</th>
                <th className={styles.num}>Сумма</th>
                <th className={styles.num}>Выплачено</th>
                <th className={styles.num}>Остаток</th>
                <th>Решение</th>
              </tr>
            </thead>
            <tbody>
              {grouped.map(({ group, items }) => [
                <tr key={group} className={styles.groupRow}><td colSpan={6}>{GROUP_LABELS[group]} · {items.length}</td></tr>,
                ...items.map(row => {
                  const choice = choices.get(row.employee_id) ?? defaultChoice(row);
                  const position = cents(row.position);
                  const canChoose = canEdit && row.status === 'ready' && row.fix_hash !== null;
                  return (
                    <tr key={row.employee_id}>
                      <td className={styles.selectCell}>
                        {canChoose && (
                          <input
                            type="checkbox"
                            aria-label={`Закрепить: ${row.full_name ?? row.employee_id}`}
                            checked={choice.selected}
                            onChange={event => update(row.employee_id, { selected: event.target.checked })}
                          />
                        )}
                      </td>
                      <td>{row.full_name ?? `ID ${row.employee_id}`}</td>
                      <td className={styles.num}>{money(row.net)}</td>
                      <td className={styles.num}>{money(row.paid)}</td>
                      <td className={styles.num}>
                        {money(row.remainder)}
                        {cents(row.debts) > 0 && <span className={styles.sub}>в т. ч. долги {money(row.debts)}</span>}
                        {cents(row.absorbed) > 0 && <span className={styles.sub}>зачтён минус {money(row.absorbed)}</span>}
                      </td>
                      <td>
                        {row.status === 'blocked' && <span className={styles.muted}>{fixationBlocksText(row.blocks)}</span>}
                        {canChoose && position > 0 && (
                          <label className={styles.check}>
                            <input type="checkbox" checked={choice.carry} onChange={event => update(row.employee_id, { carry: event.target.checked })} />
                            {money(row.position)} — долг, выплатить в {monthShort(nextMonthOf(month))}
                          </label>
                        )}
                        {canChoose && position < 0 && (
                          <label className={styles.check} title={row.carry_reason ?? undefined}>
                            <input type="checkbox" checked={choice.carry} onChange={event => update(row.employee_id, { carry: event.target.checked })} />
                            {money(row.position)} — зачесть в {monthShort(nextMonthOf(month))} (не ниже 0)
                          </label>
                        )}
                        {canChoose && position < 0 && row.carry_reason && <span className={styles.sub}>сама не ставится: {row.carry_reason}</span>}
                        {canChoose && cents(row.allocatable) > 0 && (
                          <label className={styles.check}>
                            <input type="checkbox" checked={choice.allocate} onChange={event => update(row.employee_id, { allocate: event.target.checked })} />
                            зачесть {money(row.allocatable)} выплаты сверх расчёта в долги
                          </label>
                        )}
                      </td>
                    </tr>
                  );
                }),
              ])}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

const nextMonthOf = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
};
