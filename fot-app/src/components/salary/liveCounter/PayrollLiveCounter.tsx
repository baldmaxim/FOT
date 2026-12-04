import { useEffect, useMemo, useState, type FC } from 'react';

import { usePayrollLiveCounter } from '../../../hooks/usePayrollLiveCounter';
import { formatPayrollMoney } from '../../../utils/payrollFormat';
import {
  nextShown,
  projectSnapshot,
  rublesToCents,
  type ILiveCounterShown,
  type ILiveCounterSnapshot,
} from '../../../utils/payrollLiveCounterTick';
import { OdometerDigits } from './OdometerDigits';
import styles from './PayrollLiveCounter.module.css';

interface IPayrollLiveCounterProps {
  /** Экран «Условия оплаты» на виду: иначе не опрашивать и не тикать. */
  active: boolean;
}

const TICK_MS = 1000;

const centsLabel = (cents: number): string => `${formatPayrollMoney(cents / 100) ?? '0,00'} ₽`;

/**
 * Счётчик «Зарплаты» у шестерёнки «Условий оплаты»: начислено − удержано сегодня по СУ-10 и СМ, идёт раз в секунду
 * по ставке снимка; слева — месяц (идёт вместе с ним).
 */
export const PayrollLiveCounter: FC<IPayrollLiveCounterProps> = ({ active }) => {
  const { counter, receivedAt } = usePayrollLiveCounter(active);
  // Показанное и ставка снимка, которым оно шло: допуск «не дрожать» на новом снимке — по прежней ставке.
  const [view, setView] = useState<{ shown: ILiveCounterShown | null; rateCents: number }>({ shown: null, rateCents: 0 });

  const snapshot = useMemo<ILiveCounterSnapshot | null>(() => {
    if (!counter || counter.state !== 'ready') return null;
    return {
      date: counter.date,
      todayCents: rublesToCents(counter.today.total),
      monthCents: rublesToCents(counter.month.total),
      rateCents: rublesToCents(counter.today.rate_per_minute),
      anchorMs: receivedAt - counter.age_ms,
    };
  }, [counter, receivedAt]);

  useEffect(() => {
    if (!active || !snapshot) return undefined;
    const tick = (): void => setView(previous => ({
      shown: nextShown(previous.shown, projectSnapshot(snapshot, Date.now()), previous.rateCents),
      rateCents: snapshot.rateCents,
    }));
    // Новый снимок — сразу, дальше раз в секунду.
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, TICK_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [active, snapshot]);

  // Сервер на новой дате (после полуночи считает в фоне) — вчерашнее не показывать.
  const shown = view.shown && counter && view.shown.date === counter.date ? view.shown : null;
  const todayCents = shown?.todayCents ?? 0;
  return (
    <div className={styles.root}>
      {shown && <span className={styles.month}>Месяц <span className={styles.monthValue}>{centsLabel(shown.monthCents)}</span></span>}
      <OdometerDigits cents={todayCents} muted={!shown} ariaLabel={`Сегодня ${centsLabel(todayCents)}`} />
    </div>
  );
};
