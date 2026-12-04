import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type FC } from 'react';

import { wholeRubles, type ILiveCounterShown } from '../../../utils/payrollLiveCounterTick';
import { MONTH_NAMES_RU } from '../../../utils/schedulePlan';
import { OdometerDigits } from './OdometerDigits';
import styles from './PayrollLiveCounter.module.css';

const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 0, maximumFractionDigits: 0,
});

type Hint = 'today' | 'month';

export const PayrollCounterDisplay: FC<{ date: string; shown: ILiveCounterShown | null }> = ({ date, shown }) => {
  const [hint, setHint] = useState<Hint | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const hintId = useId();
  const month = MONTH_NAMES_RU[Number(date.slice(5, 7)) - 1];
  const monthAmount = shown ? money.format(wholeRubles(shown.monthCents)) : '—';
  const todayRubles = wholeRubles(shown?.todayCents ?? 0);
  const todayAmount = shown ? money.format(todayRubles) : '—';

  useEffect(() => {
    if (!hint) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setHint(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (root.current?.contains(document.activeElement)) trigger.current?.focus();
      setHint(null);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [hint]);

  const triggerProps = (kind: Hint): ButtonHTMLAttributes<HTMLButtonElement> => ({
    type: 'button',
    className: styles.trigger,
    'aria-expanded': hint === kind,
    'aria-describedby': hint === kind ? hintId : undefined,
    onPointerEnter: event => {
      if (event.pointerType === 'touch') return;
      trigger.current = event.currentTarget;
      setHint(kind);
    },
    onFocus: event => {
      if (!event.currentTarget.matches(':focus-visible')) return;
      trigger.current = event.currentTarget;
      setHint(kind);
    },
    onClick: event => {
      trigger.current = event.currentTarget;
      const tap = event.detail > 0 && !window.matchMedia('(hover: hover)').matches;
      setHint(current => tap && current === kind ? null : kind);
    },
  });

  const panel = hint && (
    <div className={styles.panelLayer}>
      <div className={styles.panel} role="tooltip" id={hintId}>
        <div className={styles.panelHeader}>
          <strong>{hint === 'today' ? 'За сегодня' : `${month} ${date.slice(0, 4)}`}</strong>
          <strong>{hint === 'today' ? todayAmount : monthAmount}</strong>
        </div>
        {hint === 'today' ? (
          <p>
            Заработок за сегодня по доступным отделам СУ-10 и СМ. Время работы оценивается по проходам СКУД.
            Разовые доплаты прибавляются, удержания вычитаются. Сумма обновляется раз в 5 секунд.
          </p>
        ) : (
          <>
            <p>Начисления за вычетом удержаний с первого числа по сегодня. Ниже — суммы по доступным отделам СУ-10 и СМ.</p>
            {shown && (shown.departments?.length ? (
              <dl className={styles.departments} aria-label="Суммы по отделам" tabIndex={0}>
                {shown.departments.map(dept => (
                  <div key={dept.id}><dt>{dept.name}</dt><dd>{money.format(dept.rubles)}</dd></div>
                ))}
              </dl>
            ) : (
              <p>{shown.departments ? 'Пока нет отделов с ненулевой суммой.' : 'Разбивка по отделам пока недоступна.'}</p>
            ))}
          </>
        )}
        {!shown && <p>Рассчитываем сумму…</p>}
      </div>
    </div>
  );

  return (
    <div
      ref={root}
      className={styles.root}
      onPointerLeave={event => { if (event.pointerType !== 'touch') setHint(null); }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setHint(null); }}
    >
      <button {...triggerProps('month')} aria-label={`${month} ${monthAmount}. Суммы по отделам`}>
        <span className={styles.month}>{month}</span> <span className={styles.monthValue}>{monthAmount}</span>
      </button>
      {hint === 'month' && panel}
      <button {...triggerProps('today')} aria-label={`Счётчик за сегодня. ${shown ? todayAmount : 'Идёт расчёт'}`}>
        <OdometerDigits rubles={todayRubles} muted={!shown} />
      </button>
      {hint === 'today' && panel}
    </div>
  );
};
