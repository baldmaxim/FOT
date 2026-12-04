import { useEffect, useEffectEvent, useMemo, useState, type FC } from 'react';

import { usePayrollLiveCounter } from '../../../hooks/usePayrollLiveCounter';
import type { PayrollLiveCounter as CounterResponse } from '../../../services/payrollLiveCounterService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { counterSnapshot, nextShown, projectSnapshot } from '../../../utils/payrollLiveCounterTick';
import { PayrollCounterDisplay } from './PayrollCounterDisplay';

const TICK_MS = 5_000;

const RunningCounter: FC<{ counter: Extract<CounterResponse, { state: 'ready' }>; receivedAt: number }> = ({
  counter, receivedAt,
}) => {
  const snapshot = useMemo(() => counterSnapshot(counter, receivedAt), [counter, receivedAt]);
  const [view, setView] = useState(() => ({
    shown: projectSnapshot(snapshot, Date.now()),
    rateCents: snapshot.rateCents,
  }));

  // Новый снимок применяется на ближайшем тике. Опрос сервера не сдвигает интервал показа.
  const tick = useEffectEvent(() => {
    const projected = projectSnapshot(snapshot, Date.now());
    setView(previous => ({
      shown: nextShown(previous.shown, projected, previous.rateCents, snapshot),
      rateCents: snapshot.rateCents,
    }));
  });
  useEffect(() => {
    const timer = window.setInterval(tick, TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  return <PayrollCounterDisplay date={counter.date} shown={view.shown} />;
};

export const PayrollLiveCounter: FC<{ active: boolean }> = ({ active }) => {
  const { counter, receivedAt, scopeKey } = usePayrollLiveCounter(active);
  if (!active) return null;
  if (counter?.state !== 'ready') return <PayrollCounterDisplay date={counter?.date ?? moscowTodayIso()} shown={null} />;
  return <RunningCounter key={`${scopeKey}:${counter.date}`} counter={counter} receivedAt={receivedAt} />;
};
