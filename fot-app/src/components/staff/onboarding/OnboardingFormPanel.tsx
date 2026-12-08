import { useCallback, useEffect, useMemo, useState, type FC } from 'react';
import { X } from 'lucide-react';
import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useOverlayDismiss } from '../../../hooks/useOverlayDismiss';
import { hiringOnboardingService } from '../../../services/hiringOnboardingService';
import { triggerBlobDownload } from '../../../utils/download';
import { errorMessage, formatDateRu, missingItemNumbers } from './onboardingFormat';
import { OnboardingConfirmModal } from './OnboardingConfirmModal';
import { OnboardingEvents } from './OnboardingEvents';
import { OnboardingFormActions, type OnboardingPanelModal } from './OnboardingFormActions';
import { OnboardingFormFields } from './OnboardingFormFields';
import { OnboardingManagerModal } from './OnboardingManagerModal';
import { OnboardingResponsibleModal } from './OnboardingResponsibleModal';
import { OnboardingReturnModal } from './OnboardingReturnModal';
import { OnboardingStatusBadge } from './OnboardingStatusBadge';
import { useOnboardingForm } from './useOnboardingForm';
import ui from './onboarding.module.css';
import styles from './OnboardingFormPanel.module.css';

interface IOnboardingFormPanelProps {
  formId: number;
  onClose: () => void;
}

/** Бланк приёма: шапка, баннеры, 14 пунктов, история и кнопки по правам. На телефоне — на весь экран. */
export const OnboardingFormPanel: FC<IOnboardingFormPanelProps> = ({ formId, onClose }) => {
  const toast = useToast();
  const { query, form, draft, updateDraft, dirty, missing, stale, busy, save, submit, run, reload } = useOnboardingForm(formId, onClose);
  const [modal, setModal] = useState<OnboardingPanelModal | null>(null);
  const [downloading, setDownloading] = useState(false);
  const missingNumbers = useMemo(() => missingItemNumbers(missing), [missing]);

  const requestClose = useCallback(() => {
    if (dirty && !window.confirm('Есть несохранённые изменения. Закрыть без сохранения?')) return;
    onClose();
  }, [dirty, onClose]);
  const overlayHandlers = useOverlayDismiss(requestClose);

  // Escape закрывает панель, только когда поверх нет окна действия (его закрывает ModalShell).
  useEffect(() => {
    if (modal) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, requestClose]);

  const download = async () => {
    setDownloading(true);
    try {
      const { blob, filename } = await hiringOnboardingService.downloadDocx(formId);
      triggerBlobDownload(blob, filename);
    } catch (error) {
      toast.error(errorMessage(error, 'Не удалось скачать Word'));
    } finally {
      setDownloading(false);
    }
  };

  const loadError = query.error instanceof ApiError && query.error.status === 404
    ? 'Бланк не найден или вам не доступен'
    : 'Не удалось загрузить бланк';
  const name = form?.employee_full_name ?? '';

  return (
    <>
      <div className={styles.overlay} {...overlayHandlers} />
      <aside className={styles.panel} role="dialog" aria-modal="true" aria-label={name ? `Бланк приёма: ${name}` : 'Бланк приёма'}>
        <header className={styles.head}>
          <div className={styles.headText}>
            <div className={styles.headKicker}>Бланк заявки на приём на работу</div>
            <h2 className={styles.title}>{name || (query.isLoading ? 'Загрузка…' : 'Бланк приёма')}</h2>
            {form && (
              <div className={styles.headMeta}>
                <OnboardingStatusBadge status={form.status} />
                <span>Выход: <b>{formatDateRu(form.start_date)}</b></span>
                {form.position_title && <span className={styles.headPos}>{form.position_title}</span>}
              </div>
            )}
          </div>
          <button type="button" className={styles.close} onClick={requestClose} aria-label="Закрыть бланк">
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.body}>
          {query.isLoading && <div className={ui.empty}>Загрузка…</div>}
          {query.isError && !form && <div className={`${ui.banner} ${ui.bannerError}`}>{loadError}</div>}
          {form && (
            <>
              {stale && (
                <div className={`${ui.banner} ${ui.bannerWarn}`} role="alert">
                  <span className={ui.bannerTitle}>Бланк изменён в другом окне</span>
                  Обновите бланк — несохранённые правки будут сброшены.
                  <div className={ui.bannerActions}>
                    <button type="button" className={ui.btn} onClick={() => void reload()} disabled={query.isFetching}>Обновить</button>
                  </div>
                </div>
              )}
              {form.status === 'returned' && (
                <div className={`${ui.banner} ${ui.bannerWarn}`}>
                  <span className={ui.bannerTitle}>Возвращён на доработку{form.decided_by_name ? ` · ${form.decided_by_name}` : ''}</span>
                  {form.return_comment
                    ? <span className={ui.bannerText}>{form.return_comment}</span>
                    : 'Исправьте бланк и отправьте снова.'}
                </div>
              )}
              {form.status === 'cancelled' && (
                <div className={ui.banner}>
                  <span className={ui.bannerTitle}>Бланк отменён{form.cancelled_by_name ? ` · ${form.cancelled_by_name}` : ''}</span>
                  {form.cancel_reason && <span className={ui.bannerText}>{form.cancel_reason}</span>}
                </div>
              )}
              {missing && missing.length > 0 && (
                <div className={`${ui.banner} ${ui.bannerError}`} role="alert">
                  <span className={ui.bannerTitle}>Заполните пункты бланка</span>
                  <ul className={ui.bannerList}>{missing.map(item => <li key={item}>{item}</li>)}</ul>
                </div>
              )}

              <dl className={styles.people}>
                <div><dt>Руководитель</dt><dd>{form.manager_name ?? '—'}</dd></div>
                <div><dt>Ответственный</dt><dd>{form.responsible_name ?? '—'}</dd></div>
                <div><dt>Отдел</dt><dd>{form.department_name ?? '—'}</dd></div>
                <div><dt>Создал</dt><dd>{form.created_by_name ?? '—'}</dd></div>
              </dl>
              {form.salary_hidden && <p className={ui.hint}>Зарплата (п. 11–12) вам не показывается.</p>}

              <OnboardingFormFields
                form={form}
                draft={draft}
                editable={form.caps.can_edit}
                missing={missingNumbers}
                onChange={updateDraft}
              />
              <OnboardingEvents events={form.events} />
            </>
          )}
        </div>

        {form && (
          <footer className={styles.foot}>
            <OnboardingFormActions
              caps={form.caps}
              dirty={dirty}
              busy={busy}
              downloading={downloading}
              onSave={() => void save()}
              onSubmit={() => void submit()}
              onOpen={setModal}
              onDownload={() => void download()}
            />
          </footer>
        )}
      </aside>

      {form && modal === 'return' && (
        <OnboardingReturnModal
          employeeName={name}
          onClose={() => setModal(null)}
          onSubmit={comment => run(() => hiringOnboardingService.returnForm(form.id, comment), 'Бланк возвращён руководителю')}
        />
      )}
      {form && (modal === 'approve' || modal === 'responsible') && (
        <OnboardingResponsibleModal
          mode={modal === 'approve' ? 'approve' : 'change'}
          employeeName={name}
          currentUserId={form.responsible_user_id}
          onClose={() => setModal(null)}
          onSubmit={userId => (modal === 'approve'
            ? run(() => hiringOnboardingService.approve(form.id, userId), 'Бланк согласован')
            : run(() => hiringOnboardingService.setResponsible(form.id, userId), 'Ответственный назначен'))}
        />
      )}
      {form && modal === 'manager' && (
        <OnboardingManagerModal
          formId={form.id}
          employeeName={name}
          currentUserId={form.manager_user_id}
          onClose={() => setModal(null)}
          onSubmit={userId => run(() => hiringOnboardingService.changeManager(form.id, userId), 'Бланк передан новому руководителю')}
        />
      )}
      {form && modal === 'complete' && (
        <OnboardingConfirmModal
          title="Сотрудник оформлен?"
          subtitle={name}
          text="Бланк закроется со статусом «Оформлен». Отменить это нельзя."
          confirmLabel="Оформлен"
          tone="primary"
          onClose={() => setModal(null)}
          onConfirm={() => run(() => hiringOnboardingService.complete(form.id), 'Отмечено: оформлен')}
        />
      )}
      {form && modal === 'cancel' && (
        <OnboardingConfirmModal
          title="Отменить бланк?"
          subtitle={name}
          text="Бланк закроется со статусом «Отменён», участники получат уведомление."
          confirmLabel="Отменить бланк"
          tone="danger"
          withReason
          onClose={() => setModal(null)}
          onConfirm={reason => run(() => hiringOnboardingService.cancel(form.id, reason), 'Бланк отменён')}
        />
      )}
    </>
  );
};
