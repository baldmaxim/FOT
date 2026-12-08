import { useState, type FC } from 'react';
import { Link } from 'react-router-dom';
import {
  hiringRequestService, CANDIDATE_STATUS_META,
  type CandidateStatus, type IHiringCandidate, type IHiringCandidateOnboardingForm,
} from '../../../services/hiringRequestService';
import { useToast } from '../../../contexts/ToastContext';
import { useOverlayDismiss } from '../../../hooks/useOverlayDismiss';
import { ApiError } from '../../../api/client';
import { OnboardingStatusBadge } from '../onboarding/OnboardingStatusBadge';
import { Avatar, fmtDate } from './hiringUi';
import { OfferAcceptedModal } from './OfferAcceptedModal';
import styles from './hiring.module.css';

/** Бланки приёма у кандидата (миграция 399). enabled=false — всё как до бланков. */
export interface ICandidateOnboarding {
  enabled: boolean;
  /** Живой (не отменённый) бланк кандидата. */
  form: IHiringCandidateOnboardingForm | null;
  /** Есть вкладка «Приём на работу» — бейдж ведёт в бланк. */
  canView: boolean;
}

interface IHiringCandidateRowProps {
  c: IHiringCandidate;
  requestId: number;
  canWork: boolean;
  canApprove: boolean;
  canVerdict: boolean;
  approvedReached: boolean;
  onboarding: ICandidateOnboarding;
  onChanged: () => void;
}

// ===== Кандидат =====
export const HiringCandidateRow: FC<IHiringCandidateRowProps> = ({ c, requestId, canWork, canApprove, canVerdict, approvedReached, onboarding, onChanged }) => {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [fbEdit, setFbEdit] = useState<string | null>(null);
  const [vModal, setVModal] = useState<'invite' | 'reject' | null>(null);
  const [offerOpen, setOfferOpen] = useState(false);
  const onErr = (e: unknown) => toast.error(e instanceof ApiError ? e.message : 'Ошибка');

  // «Пригласить»/«Отказать» — вердикт по кандидату (мнение): сторона заявителя
  // (включая заместителя) и рекрутёр/HR.

  const status = c.applicant_approved ? { label: 'Кандидат выбран', color: 'var(--success)' } : CANDIDATE_STATUS_META[c.status];
  const liveForm = onboarding.enabled ? onboarding.form : null;
  // Уход со статуса «Принят» сервер отменяет только незавершённый бланк — оформленный остаётся.
  const formWillBeCancelled = liveForm != null && liveForm.status !== 'completed' && liveForm.status !== 'cancelled';
  const approve = async (v: boolean) => { try { await hiringRequestService.approveCandidate(requestId, c.id, v); onChanged(); } catch (e) { onErr(e); } };
  const saveFb = async () => { try { await hiringRequestService.updateCandidate(requestId, c.id, { applicant_feedback: fbEdit ?? '' }); setFbEdit(null); onChanged(); } catch (e) { onErr(e); } };
  const changeStatus = async (s: CandidateStatus) => {
    if (s === c.status) return;
    // «Принял оффер»: дата выхода и руководитель — бланк приёма уходит руководителю (статус ставит сервер).
    if (s === 'accepted' && onboarding.enabled && !liveForm) { setOfferOpen(true); return; }
    if (c.status === 'accepted' && s !== 'accepted' && formWillBeCancelled
      && !window.confirm('Бланк приёма будет отменён. Сменить статус кандидата?')) return;
    try { await hiringRequestService.updateCandidate(requestId, c.id, { status: s }); onChanged(); } catch (e) { onErr(e); }
  };
  const submitVerdict = async (verdict: 'invite' | 'reject', comment: string) => {
    try { await hiringRequestService.setCandidateVerdict(requestId, c.id, verdict, comment); setVModal(null); onChanged(); } catch (e) { onErr(e); }
  };

  // Тултип при наведении: вердикт («от какой кнопки») + комментарии раздельно по роли.
  const verdictText = c.applicant_verdict === 'invite' ? 'Пригласить' : c.applicant_verdict === 'reject' ? 'Отказать' : null;
  const rowTip = [
    verdictText ? `Вердикт: ${verdictText}` : null,
    c.applicant_feedback ? `Заказчик: ${c.applicant_feedback}` : null,
    c.seeker_feedback ? `HR: ${c.seeker_feedback}` : null,
  ].filter(Boolean).join('\n') || undefined;

  const showOnboardingLine = onboarding.enabled && c.status === 'accepted' && (liveForm != null || canWork);

  return (
    <div className={styles.cand}>
      <div className={styles.candRow} onClick={() => setOpen(o => !o)} title={rowTip}>
        <Avatar name={c.full_name} id={c.id} />
        <span className={styles.candName}>{c.full_name}</span>
        {canVerdict && (
          <>
            <button
              className={`${styles.mini} ${styles.ok} ${c.applicant_verdict === 'invite' ? styles.approved : ''}`}
              title="Пригласить кандидата (с комментарием)"
              onClick={e => { e.stopPropagation(); setVModal('invite'); }}
            >Пригласить</button>
            <button
              className={`${styles.mini} ${styles.no} ${c.applicant_verdict === 'reject' ? styles.rejected : ''}`}
              title="Отказать кандидату (с комментарием)"
              onClick={e => { e.stopPropagation(); setVModal('reject'); }}
            >Отказать</button>
          </>
        )}
        <span className={styles.cpill} style={{ color: status.color, background: c.applicant_approved ? 'var(--success-muted,rgba(34,197,94,.13))' : 'var(--surface-elevated)' }}>{c.applicant_approved ? '✓ ' : ''}{status.label}</span>
        {c.hh_resume_url && <a className={styles.hh} href={c.hh_resume_url} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>HH ↗</a>}
      </div>
      {showOnboardingLine && (
        <div className={styles.candOnboarding}>
          {liveForm ? (
            onboarding.canView ? (
              <Link className={styles.candOnboardingLink} to={`/employee/onboarding?form=${liveForm.form_id}`} title="Открыть бланк приёма">
                <OnboardingStatusBadge status={liveForm.status} prefix="Бланк: " />
              </Link>
            ) : (
              <OnboardingStatusBadge status={liveForm.status} prefix="Бланк: " />
            )
          ) : (
            <button type="button" className={`${styles.mini} ${styles.ok} ${styles.candOnboardingBtn}`} onClick={() => setOfferOpen(true)}>
              Бланк приёма
            </button>
          )}
          {liveForm && <span className={styles.candOnboardingDate}>выход {fmtDate(liveForm.start_date)}</span>}
        </div>
      )}
      {vModal && (
        <CandidateVerdictModal
          action={vModal}
          candidateName={c.full_name}
          onClose={() => setVModal(null)}
          onSubmit={submitVerdict}
        />
      )}
      {offerOpen && (
        <OfferAcceptedModal
          candidateId={Number(c.id)}
          candidateName={c.full_name}
          onClose={() => setOfferOpen(false)}
          onDone={onChanged}
        />
      )}
      {open && (
        <div className={styles.candDet}>
          <div className={styles.candLine}>
            {c.phone && <span>📞 {c.phone}</span>}
            {c.salary_expectation && <span>💰 {c.salary_expectation}</span>}
            {c.interview_at && <span>📅 {fmtDate(c.interview_at)}</span>}
          </div>
          {c.seeker_feedback && <div className={styles.fb}>
            <div className={styles.fbLabel}>Отзыв соискателя <span className={styles.by}>· записал HR</span></div>
            <div className={`${styles.note} ${styles.noteSeeker}`}>{c.seeker_feedback}</div>
          </div>}
          <div className={styles.fb}>
            <div className={styles.fbLabel}>
              Отзыв заявителя <span className={styles.by}>· нач. отдела</span>
              {canVerdict && fbEdit === null && <button className={styles.mini} onClick={() => setFbEdit(c.applicant_feedback ?? '')}>{c.applicant_feedback ? '✎ Изменить' : '＋ Добавить'}</button>}
            </div>
            {fbEdit !== null ? (
              <div>
                <textarea className={styles.poolSearch} style={{ minHeight: 60, marginBottom: 6 }} value={fbEdit} onChange={e => setFbEdit(e.target.value)} placeholder="Ваша оценка кандидата" />
                <div className={styles.candActs}>
                  <button className={`${styles.mini} ${styles.ok}`} onClick={saveFb}>Сохранить</button>
                  <button className={styles.mini} onClick={() => setFbEdit(null)}>Отмена</button>
                </div>
              </div>
            ) : c.applicant_feedback
              ? <div className={`${styles.note} ${styles.noteApplicant}`}>{c.applicant_feedback}</div>
              : <div className={`${styles.note} ${styles.noteEmpty}`}>Отзыва заявителя пока нет.</div>}
          </div>
          <div className={styles.candActs}>
            {canApprove && (
              <button
                className={`${styles.mini} ${c.applicant_approved ? styles.approved : styles.approve}`}
                disabled={!c.applicant_approved && approvedReached}
                title={!c.applicant_approved && approvedReached ? 'Достигнут лимит выбранных' : ''}
                onClick={() => approve(!c.applicant_approved)}
              >{c.applicant_approved ? '✓ Утверждён вами' : 'Утвердить'}</button>
            )}
            {canWork && (
              <select className={styles.mini} value={c.status} onChange={e => changeStatus(e.target.value as CandidateStatus)}>
                {Object.entries(CANDIDATE_STATUS_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// Модалка комментария к вердикту «Пригласить»/«Отказать». Комментарий необязателен.
const CandidateVerdictModal: FC<{
  action: 'invite' | 'reject';
  candidateName: string;
  onClose: () => void;
  onSubmit: (action: 'invite' | 'reject', comment: string) => void;
}> = ({ action, candidateName, onClose, onSubmit }) => {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const overlayHandlers = useOverlayDismiss(onClose);
  const title = action === 'invite' ? 'Пригласить кандидата' : 'Отказать кандидату';
  const submit = () => { setBusy(true); onSubmit(action, comment); };
  return (
    <div className={styles.overlay} {...overlayHandlers}>
      <div className={`${styles.modal} ${styles.modalSm}`}>
        <div className={styles.modalHead}><div><h3>{title}</h3><p>{candidateName}</p></div><button className={styles.x} onClick={onClose}>✕</button></div>
        <div className={styles.modalBody}>
          <div className={`${styles.field} ${styles.full}`}>
            <label>Комментарий</label>
            <textarea placeholder="Необязательно: ваша оценка кандидата" value={comment} onChange={e => setComment(e.target.value)} autoFocus />
          </div>
        </div>
        <div className={styles.modalFoot}>
          <button className={styles.btnGhost} onClick={onClose} disabled={busy}>Отмена</button>
          <button className={action === 'invite' ? styles.btnPrimary : styles.btnDanger} onClick={submit} disabled={busy}>
            {action === 'invite' ? 'Пригласить' : 'Отказать'}
          </button>
        </div>
      </div>
    </div>
  );
};
