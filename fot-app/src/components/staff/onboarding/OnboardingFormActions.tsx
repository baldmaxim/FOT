import { useState, type FC } from 'react';
import { FileDown, MoreHorizontal } from 'lucide-react';
import type { IOnboardingCaps, OnboardingStatus } from '../../../services/hiringOnboardingService';
import ui from './onboarding.module.css';
import styles from './OnboardingFormPanel.module.css';

export type OnboardingPanelModal =
  | 'hr_return' | 'hr_pass' | 'return' | 'reject' | 'approve' | 'offer_accepted' | 'offer_declined' | 'start_date'
  | 'schedule' | 'complete' | 'cancel' | 'manager';

interface IOnboardingFormActionsProps {
  caps: IOnboardingCaps;
  status: OnboardingStatus;
  dirty: boolean;
  busy: boolean;
  downloading: boolean;
  onSave: () => void;
  onSubmit: () => void;
  onOpen: (modal: OnboardingPanelModal) => void;
  onDownload: () => void;
}

/** Кнопки бланка по правам (caps) — их считает сервер. Главное действие шага — справа, цветом. */
export const OnboardingFormActions: FC<IOnboardingFormActionsProps> = ({
  caps,
  status,
  dirty,
  busy,
  downloading,
  onSave,
  onSubmit,
  onOpen,
  onDownload,
}) => {
  const [moreOpen, setMoreOpen] = useState(false);
  // Назначить оформление — главное действие шага; перенос назначенного — второстепенное.
  const scheduleMain = caps.can_schedule && status === 'offer_accepted';
  const rescheduleMore = caps.can_schedule && status === 'scheduled';
  const hasMain = caps.can_edit || caps.can_submit || caps.can_hr_review || caps.can_decide || caps.can_answer_offer
    || scheduleMain || caps.can_complete;
  // На телефоне второстепенные кнопки — под «Ещё», чтобы подвал не съедал экран; с 768px видны всегда.
  const collapsible = hasMain;
  return (
    <div className={styles.actions}>
      {hasMain && (
        <div className={styles.actionsMain}>
          {caps.can_edit && (
            <button type="button" className={ui.btn} onClick={onSave} disabled={busy || !dirty}>
              Сохранить
            </button>
          )}
          {caps.can_submit && (
            <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={onSubmit} disabled={busy}>
              Отправить на проверку
            </button>
          )}
          {caps.can_hr_review && (
            <>
              <button type="button" className={ui.btn} onClick={() => onOpen('hr_return')} disabled={busy}>
                Вернуть на доработку
              </button>
              <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={() => onOpen('hr_pass')} disabled={busy}>
                Передать на согласование
              </button>
            </>
          )}
          {caps.can_decide && (
            <>
              <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={() => onOpen('reject')} disabled={busy}>
                Не согласовать
              </button>
              <button type="button" className={ui.btn} onClick={() => onOpen('return')} disabled={busy}>
                Вернуть на доработку
              </button>
              <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={() => onOpen('approve')} disabled={busy}>
                Согласовать
              </button>
            </>
          )}
          {caps.can_answer_offer && (
            <>
              <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={() => onOpen('offer_declined')} disabled={busy}>
                Отказался
              </button>
              <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={() => onOpen('offer_accepted')} disabled={busy}>
                Принял оффер
              </button>
            </>
          )}
          {scheduleMain && (
            <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={() => onOpen('schedule')} disabled={busy}>
              Назначить оформление
            </button>
          )}
          {caps.can_complete && (
            <button type="button" className={`${ui.btn} ${ui.btnSuccess}`} onClick={() => onOpen('complete')} disabled={busy}>
              Оформлен
            </button>
          )}
          {collapsible && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost} ${styles.moreToggle}`}
              onClick={() => setMoreOpen(open => !open)}
              aria-expanded={moreOpen}
              aria-label={moreOpen ? 'Скрыть действия' : 'Ещё действия'}
            >
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <div className={`${styles.actionsMore} ${collapsible && !moreOpen ? styles.actionsMoreCollapsed : ''}`}>
        {rescheduleMore && (
          <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={() => onOpen('schedule')} disabled={busy}>
            Перенести оформление
          </button>
        )}
        {caps.can_change_start_date && (
          <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={() => onOpen('start_date')} disabled={busy}>
            Изменить дату выхода
          </button>
        )}
        {caps.can_change_manager && (
          <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={() => onOpen('manager')} disabled={busy}>
            Сменить руководителя
          </button>
        )}
        {caps.can_cancel && (
          <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={() => onOpen('cancel')} disabled={busy}>
            Отменить бланк
          </button>
        )}
        <button
          type="button"
          className={`${ui.btn} ${ui.btnGhost}`}
          onClick={onDownload}
          disabled={downloading}
          title={dirty ? 'В Word попадёт сохранённый бланк — без несохранённых правок' : undefined}
        >
          <FileDown size={16} aria-hidden="true" /> Скачать Word
        </button>
      </div>
    </div>
  );
};
