import { useEffect, useState, type FC } from 'react';
import { X } from 'lucide-react';

import { ApiError } from '../../api/client';
import type { IPayrollRemainderApprovalState } from '../../hooks/usePayrollRemainderApproval';
import {
  payrollRemainderApprovalsService,
  REMAINDER_APPROVAL_CHUNK,
  type IRemainderApprovalOutcome,
} from '../../services/payrollRemainderApprovalsService';
import { formatPaidAmount } from '../../utils/payrollPaid';
import { chunkRows } from '../../utils/payrollRemainderApproval';
import {
  ApprovalConfirmDialog,
  ApprovalResultDialog,
  type ApprovalConfirm,
  type IApprovalResult,
} from './PayrollRemainderApprovalDialogs';
import styles from './PayrollRemainderApproval.module.css';

const errorText = (err: unknown): string => (err instanceof ApiError ? err.message : 'Не удалось связаться с ФОТ');
const sumCents = (amounts: readonly string[]): string => (
  (amounts.reduce((sum, amount) => sum + Math.round(Number(amount) * 100), 0) / 100).toFixed(2)
);

/** Кнопка «К выплате» в панели «Расчётов»: включает и выключает выбор строк; включённая — синяя, с крестиком. */
export const PayrollRemainderApprovalToggle: FC<{ approval: IPayrollRemainderApprovalState; className: string }> = ({
  approval, className,
}) => (
  <button
    type="button"
    className={approval.selecting ? `${className} ${styles.toggleOn}` : className}
    aria-pressed={approval.selecting}
    // Выйти из выбора можно всегда, войти — при одном месяце и загруженной таблице.
    disabled={!approval.selecting && !approval.available}
    title={approval.selecting ? 'Выйти из выбора' : approval.unavailableReason ?? 'Выбрать сотрудников, чей остаток получит 1С'}
    onClick={approval.toggleSelecting}
  >
    К выплате
    {approval.selecting && <X size={14} aria-hidden="true" />}
  </button>
);

/**
 * Панель режима «К выплате»: сколько выбрано и на какую сумму, «Отправить к выплате» и «Снять с выплаты» с
 * подтверждением, отправка порциями с ходом, итог — кто не ушёл и почему. Сбой порции останавливает отправку: принятые
 * раньше остаются, повторная отправка их не удвоит (отметка перезаписывается).
 */
export const PayrollRemainderApprovalBar: FC<{ approval: IPayrollRemainderApprovalState }> = ({ approval }) => {
  const { month, summary, selectedCount, available, unavailableReason } = approval;
  const [confirm, setConfirm] = useState<ApprovalConfirm | null>(null);
  const [progress, setProgress] = useState<{ kind: 'approve' | 'revoke'; done: number; total: number } | null>(null);
  const [result, setResult] = useState<IApprovalResult | null>(null);
  const busy = progress !== null;
  const { toggleSelecting } = approval;

  // Esc выходит из выбора. Пока идёт отправка или открыто окно (своё или любое другое) — Esc его: окно закрывается,
  // режим остаётся.
  useEffect(() => {
    if (busy || confirm || result) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[aria-modal="true"]')) return;
      toggleSelecting();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, confirm, result, toggleSelecting]);

  const names = (ids: readonly number[]): Map<number, string> => {
    const wanted = new Set(ids);
    return new Map(approval.rows.filter(row => wanted.has(row.employee_id)).map(row => [row.employee_id, row.full_name ?? `ID ${row.employee_id}`]));
  };

  const runApprove = async (runMonth: string): Promise<void> => {
    const rows = summary.send;
    const outcome: IRemainderApprovalOutcome = { accepted: [], rejected: [] };
    let error: string | null = null;
    let processed = 0;
    setProgress({ kind: 'approve', done: 0, total: rows.length });
    for (const chunk of chunkRows(rows, REMAINDER_APPROVAL_CHUNK)) {
      try {
        const part = await payrollRemainderApprovalsService.approve(runMonth, chunk);
        outcome.accepted.push(...part.accepted);
        outcome.rejected.push(...part.rejected);
      } catch (err) {
        error = errorText(err);
        break;
      }
      processed += chunk.length;
      setProgress({ kind: 'approve', done: processed, total: rows.length });
    }
    const byId = names(outcome.rejected.map(row => row.employee_id));
    setProgress(null);
    setResult({
      kind: 'approve',
      done: outcome.accepted.length,
      doneTotal: sumCents(outcome.accepted.map(row => row.amount)),
      rejected: outcome.rejected.map(row => ({ ...row, name: byId.get(row.employee_id) ?? `ID ${row.employee_id}` })),
      error,
      notSent: rows.length - processed,
    });
    approval.finish();
  };

  const runRevoke = async (runMonth: string): Promise<void> => {
    const ids = summary.approvedIds;
    setProgress({ kind: 'revoke', done: 0, total: ids.length });
    let revoked: number[] = [];
    let error: string | null = null;
    try {
      revoked = await payrollRemainderApprovalsService.revoke(runMonth, ids);
    } catch (err) {
      error = errorText(err);
    }
    setProgress(null);
    setResult({ kind: 'revoke', done: revoked.length, doneTotal: null, rejected: [], error, notSent: error ? ids.length : 0 });
    approval.finish();
  };

  const start = (): void => {
    if (!confirm || month === null) return;
    void (confirm.kind === 'approve' ? runApprove(month) : runRevoke(month));
  };

  return (
    <div className={styles.bar} role="region" aria-label="К выплате">
      <div className={styles.info} aria-live="polite">
        {busy ? (
          progress.kind === 'approve'
            ? <>Проверяем остаток и отправляем: {progress.done} из {progress.total}…</>
            : <>Снимаем с выплаты: {progress.total}…</>
        ) : selectedCount === 0 ? (
          <>Отметьте сотрудников галочкой — 1С выплатит им «Остаток к выплате»</>
        ) : (
          <>
            Выбрано: <strong>{selectedCount}</strong> · к отправке <strong>{summary.send.length}</strong> на{' '}
            <strong>{formatPaidAmount(Number(summary.sendTotal))} ₽</strong>
            {summary.alreadyApproved > 0 && <> · уже к выплате {summary.alreadyApproved}</>}
            {summary.skipped > 0 && <> · без остатка {summary.skipped}</>}
          </>
        )}
        {!busy && !available && unavailableReason && <span className={styles.hint}> {unavailableReason}</span>}
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primary}
          disabled={busy || !available || summary.send.length === 0}
          onClick={() => setConfirm({ kind: 'approve', count: summary.send.length, total: summary.sendTotal })}
        >
          Отправить к выплате
        </button>
        <button
          type="button"
          className={styles.secondary}
          disabled={busy || !available || summary.approvedIds.length === 0}
          onClick={() => setConfirm({ kind: 'revoke', count: summary.approvedIds.length })}
        >
          Снять с выплаты
        </button>
        <button type="button" className={styles.secondary} disabled={busy} onClick={approval.toggleSelecting}>
          Готово
        </button>
      </div>

      {confirm && month !== null && (
        <ApprovalConfirmDialog month={month} confirm={confirm} onConfirm={start} onClose={() => setConfirm(null)} />
      )}
      {result && month !== null && <ApprovalResultDialog month={month} result={result} onClose={() => setResult(null)} />}
    </div>
  );
};
