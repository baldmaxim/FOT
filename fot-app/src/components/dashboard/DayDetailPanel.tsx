import { type FC, lazy, Suspense } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { selectVisibleHours, formatHoursLabel, formatSecondsHms } from '../../utils/hoursDisplay';
import { STATUS_LABEL_RU } from '../../utils/dayStatus';
import { useDayPresence } from '../../hooks/useDayPresence';
import type { IDayFocusPayload } from './MyMonthTimesheet';
import { MyTimesheetObjectField } from './MyTimesheetObjectField';
import styles from './DayDetailPanel.module.css';

const EmployeeSkudSection = lazy(() =>
  import('../employees/EmployeeSkudSection').then((m) => ({ default: m.EmployeeSkudSection })),
);

interface IDayDetailPanelProps {
  employeeId: number;
  employeeName: string;
  focusedDay: string;
  payload: IDayFocusPayload;
  focusKey: number;
  /** Объект табелирования: undefined — сотрудник ещё не загружен, null — объекта нет. */
  timesheetObjectLabel?: string | null;
}

type Approval = 'auto_approved' | 'pending' | 'approved' | 'rejected';

const APPROVAL_LABEL: Record<Approval, string> = {
  auto_approved: 'Учтено',
  pending: 'На согласовании',
  approved: 'Согласовано',
  rejected: 'Отклонено',
};

/* Подсказки строк итогов — перехватывает глобальный TooltipHost (data-tooltip). */
const PRESENCE_TIP = 'Сумма интервалов «вход → выход» по проходам СКУД; текущий незакрытый вход считается до текущей секунды. Перерывы между интервалами не входят, обед не вычтен. Та же цифра — в полосе присутствия и в плашках «Проходов СКУД».';
const CREDITED_TIP = 'Часы, попадающие в табель: из присутствия дополнительно вычитается обед по графику. Значение считает сервер, поэтому оно обновляется не каждую секунду.';

const approvalClass = (status?: string | null): string => {
  if (status === 'pending') return styles.badgePending;
  if (status === 'rejected') return styles.badgeRejected;
  return styles.badgeApproved;
};

const ApprovalBadge: FC<{ status?: string | null }> = ({ status }) => {
  const key = (status ?? 'auto_approved') as Approval;
  return <span className={`${styles.badge} ${approvalClass(status)}`}>{APPROVAL_LABEL[key] ?? 'Учтено'}</span>;
};

export const DayDetailPanel: FC<IDayDetailPanelProps> = ({
  employeeId,
  employeeName,
  focusedDay,
  payload,
  focusKey,
  timesheetObjectLabel,
}) => {
  const { showActualHours } = useAuth();
  const { entry, objectEntries, ds, isProblematic, weekendHint } = payload;

  const visibleHours = selectVisibleHours(entry, showActualHours);
  const dateLabel = new Date(focusedDay + 'T00:00').toLocaleDateString('ru-RU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

  // Реальные объектные строки (СКУД + manual_object). Эхо day-level корректировки скрываем.
  const realObjects = objectEntries.filter((o) => !o.from_day_level);
  const dayLevelCorrection = entry?.is_correction ? entry : null;

  // Заголовок «Корректировки» — только если есть реальная корректировка; иначе это просто
  // разбивка факта из СКУД по объекту → «Часы по объектам».
  const hasRealCorrection = realObjects.some((o) => o.is_correction);
  // Показываем объект всегда, даже если он за день один (без подавления «избыточной» разбивки).
  const showObjects = realObjects.length > 0;
  const objectsTitle = hasRealCorrection ? 'Корректировки по объектам' : 'Часы по объектам';

  // Сегодняшний день: главная цифра — сырое присутствие по проходам, посчитанное до
  // текущей секунды из общего для экрана «сейчас». Она совпадает с итогом полосы
  // «Интервалы присутствия» и чипом в «Проходах СКУД». Табельные часы (присутствие
  // минус обед по графику) показываем отдельной строкой, чтобы разница была явной.
  const presence = useDayPresence(employeeId, focusedDay);
  const breakMinutes = entry?.break_minutes ?? 0;
  const breakSecondsFallback = breakMinutes * 60;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <span className={styles.date}>{dateLabel}</span>
        <span className={styles.status}>{STATUS_LABEL_RU[ds]}</span>
      </div>

      {/* Подсказка рамки календаря: на телефоне наведения нет, поэтому — строкой по нажатию на день. */}
      {weekendHint ? <div className={styles.weekendHint}>{weekendHint}</div> : null}

      {presence.hasData ? (
        <div className={styles.hoursRow} data-tooltip={PRESENCE_TIP}>
          <span className={styles.hoursLabel}>
            Присутствие
            {presence.isLive ? <span className={styles.liveDot} aria-label="на месте сейчас" /> : null}
          </span>
          <span className={styles.hoursValue}>{formatSecondsHms(presence.workSeconds)}</span>
        </div>
      ) : visibleHours != null && visibleHours > 0 ? (
        <div className={styles.hoursRow}>
          <span className={styles.hoursLabel}>Часы</span>
          <span className={styles.hoursValue}>{formatHoursLabel(visibleHours)}</span>
        </div>
      ) : null}

      {(presence.hasData ? presence.breakSeconds : breakSecondsFallback) > 0 ? (
        <div className={styles.hoursRow}>
          <span className={styles.hoursLabel}>Перерывы</span>
          <span className={styles.hoursValue}>
            {formatSecondsHms(presence.hasData ? presence.breakSeconds : breakSecondsFallback)}
          </span>
        </div>
      ) : null}

      {presence.hasData && visibleHours != null && visibleHours > 0 ? (
        <div className={`${styles.hoursRow} ${styles.hoursRowSecondary}`} data-tooltip={CREDITED_TIP}>
          <span className={styles.hoursLabel}>Зачтено в табель</span>
          <span className={styles.hoursValueSecondary}>{formatHoursLabel(visibleHours)}</span>
        </div>
      ) : null}

      {/* Корректировки/часы из табеля по объектам (#10) */}
      {showObjects ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>{objectsTitle}</div>
          <ul className={styles.objectList}>
            {realObjects.map((o) => (
              <li key={o.object_key} className={styles.objectItem}>
                <div className={styles.objectMain}>
                  <span className={styles.objectName}>{o.object_name}</span>
                  <span className={styles.objectHours}>{formatHoursLabel(o.hours_worked)}</span>
                </div>
                <div className={styles.objectMeta}>
                  {o.is_correction ? <ApprovalBadge status={o.approval_status} /> : <span className={styles.muted}>по СКУД</span>}
                  {o.corrected_by_name ? <span className={styles.muted}>· {o.corrected_by_name}</span> : null}
                </div>
                {o.notes ? <div className={styles.objectNotes}>{o.notes}</div> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Day-level корректировка без объекта (легаси/особые случаи) */}
      {dayLevelCorrection && realObjects.length === 0 ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>Корректировка табеля</div>
          <div className={styles.objectMeta}>
            <ApprovalBadge status={dayLevelCorrection.approval_status} />
            {dayLevelCorrection.corrected_by_name ? (
              <span className={styles.muted}>· {dayLevelCorrection.corrected_by_name}</span>
            ) : null}
          </div>
          {dayLevelCorrection.notes ? (
            <div className={styles.objectNotes}>{dayLevelCorrection.notes}</div>
          ) : null}
          {dayLevelCorrection.approved_by_name ? (
            <div className={styles.muted}>Согласовал: {dayLevelCorrection.approved_by_name}</div>
          ) : null}
        </div>
      ) : null}

      {!entry && realObjects.length === 0 ? (
        <div className={styles.empty}>Нет данных по этому дню</div>
      ) : null}

      {/* Объект табелирования — не зависит от дня, виден всегда (миграция 288) */}
      {timesheetObjectLabel !== undefined ? (
        <MyTimesheetObjectField label="Объект табелирования" value={timesheetObjectLabel} layout="row" />
      ) : null}

      {/* Проходы СКУД — только для проблемных («жёлтых») дней (#7) */}
      {isProblematic ? (
        <div className={styles.skudSection}>
          <div className={styles.sectionTitle}>Проходы СКУД</div>
          <Suspense fallback={<div className={styles.muted}>Загрузка событий…</div>}>
            <EmployeeSkudSection
              employeeId={employeeId}
              employeeName={employeeName}
              focusDate={focusedDay}
              focusKey={focusKey}
              externalViewMode="day"
              externalViewDate={focusedDay}
            />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
};
