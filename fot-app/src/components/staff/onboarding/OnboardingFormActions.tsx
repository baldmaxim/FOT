import { useState, type FC } from 'react';
import { FileDown, MoreHorizontal } from 'lucide-react';
import type { IOnboardingCaps } from '../../../services/hiringOnboardingService';
import ui from './onboarding.module.css';
import styles from './OnboardingFormPanel.module.css';

export type OnboardingPanelModal = 'return' | 'approve' | 'responsible' | 'complete' | 'cancel' | 'manager';

interface IOnboardingFormActionsProps {
  caps: IOnboardingCaps;
  dirty: boolean;
  busy: boolean;
  downloading: boolean;
  onSave: () => void;
  onSubmit: () => void;
  onOpen: (modal: OnboardingPanelModal) => void;
  onDownload: () => void;
}

/** Кнопки бланка по правам (caps) — их считает сервер. */
export const OnboardingFormActions: FC<IOnboardingFormActionsProps> = ({
  caps,
  dirty,
  busy,
  downloading,
  onSave,
  onSubmit,
  onOpen,
  onDownload,
}) => {
  const [moreOpen, setMoreOpen] = useState(false);
  const hasMain = caps.can_edit || caps.can_submit || caps.can_decide || caps.can_complete;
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
              Отправить на согласование
            </button>
          )}
          {caps.can_decide && (
            <>
              <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={() => onOpen('return')} disabled={busy}>
                Вернуть на доработку
              </button>
              <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={() => onOpen('approve')} disabled={busy}>
                Согласовать
              </button>
            </>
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
        {caps.can_set_responsible && (
          <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={() => onOpen('responsible')} disabled={busy}>
            Сменить ответственного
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
