import type { FC } from 'react';
import { ONBOARDING_EVENT_LABELS, type IOnboardingEvent } from '../../../services/hiringOnboardingService';
import { formatDateTimeRu } from './onboardingFormat';
import styles from './OnboardingFormPanel.module.css';

/** История бланка: кто и когда отправил, вернул, согласовал. */
export const OnboardingEvents: FC<{ events: IOnboardingEvent[] }> = ({ events }) => (
  <section className={styles.history} aria-label="История бланка">
    <h4 className={styles.sectionTitle}>История</h4>
    {events.length === 0 ? (
      <p className={styles.historyEmpty}>Событий пока нет</p>
    ) : (
      <ol className={styles.timeline}>
        {events.map(event => (
          <li key={event.id} className={styles.event} data-kind={event.kind}>
            <div className={styles.eventHead}>
              <span className={styles.eventTitle}>{ONBOARDING_EVENT_LABELS[event.kind] ?? event.kind}</span>
              <time className={styles.eventTime} dateTime={event.created_at}>{formatDateTimeRu(event.created_at)}</time>
            </div>
            <div className={styles.eventAuthor}>{event.author_name ?? 'Система'}</div>
            {event.body && <div className={styles.eventBody}>{event.body}</div>}
          </li>
        ))}
      </ol>
    )}
  </section>
);
