import { type FC, type ReactNode, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check, X, Send, RotateCcw, AlertCircle, Lock, Unlock,
  Upload, FileText, ChevronDown, MessageSquare, HelpCircle,
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import {
  timesheetApprovalService,
  APPROVAL_STATUS_LABELS,
  type ITimesheetApproval,
  type IApprovalAttachment,
  type TimesheetSubmissionMode,
} from '../../services/timesheetApprovalService';
import { ApiError } from '../../api/client';
import { useTimesheetApprovalStatus, useTimesheetDepartmentApprovals } from '../../hooks/useTimesheetApprovalData';
import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { AttachmentList } from './AttachmentList';
import {
  formatTimesheetRangeLabel,
  getAllowedSubmissionHalf,
  getHalfRange,
  isAllowedSubmissionRange,
  isRangeWithinCompletedHalves,
} from '../../utils/timesheetApprovalPeriod';
import {
  TimesheetSubmitConfirmModal,
  type ISubmitProblemEmployee,
} from './TimesheetSubmitConfirmModal';
import { STATUS_COLORS, STATUS_ICONS } from './timesheetApprovalStatus';
import { formatPendingDecisions, isWaitingWeekends, PENDING_WEEKENDS_LABEL } from '../../utils/pendingDecisions';
import { summarizeMonthHalves, type IMonthHalvesSummary } from '../../utils/departmentPeriodActions';
import { canDeleteApprovalMemo, isApprovalMemoEditable, isApprovalOpenedForEdits } from '../../utils/timesheetApprovalMemo';
import { TimesheetDepartmentPeriodActions } from './TimesheetDepartmentPeriodActions';

interface IProps {
  /**
   * Режим подачи:
   *  - 'department' — обычная подача отдела (требуется departmentId);
   *  - 'personal'   — персональная подача руководителя «по людям» (departmentId игнорируется,
   *                   бэк определяет автора и состав через employee_id).
   */
  submissionMode: TimesheetSubmissionMode;
  departmentId: string | null;
  startDate: string;
  endDate: string;
  compact?: boolean;
  allowReview?: boolean;
  submitProblems?: ISubmitProblemEmployee[];
}

interface IMissingDay {
  date: string;
  employee_id: number;
  employee_name: string | null;
  kind: 'leave_request' | 'weekend_no_correction';
  reason: string;
}

const formatDayLabel = (iso: string): string => {
  const [, m, d] = iso.split('-');
  return `${Number(d)}.${m}`;
};

interface IActiveCardProps {
  approval: ITimesheetApproval | null;
  canSubmitDepartment: boolean;
  /** Возврат УТВЕРЖДЁННОГО периода в черновик — только админ (зеркалит гард бэкенда). */
  canRecallApproved: boolean;
  /** Открыть/закрыть сданный период — админ и кадровая служба. */
  canToggleLock: boolean;
  /** Период сейчас открыт для правок. */
  periodUnlocked: boolean;
  /**
   * Кнопки «Открыть/Закрыть табель» отдела (вместе с личными табелями его людей). Есть — вместо прежних
   * кнопок по одной подаче.
   */
  periodActions?: ReactNode;
  /**
   * «Весь месяц» без подачи на 1–31, но с подачами половин: подача за месяц недоступна (подают по половинам),
   * статус в компактном блоке — сводный по половинам.
   */
  monthSummary?: IMonthHalvesSummary | null;
  /** Подача ещё неизвестна (грузится сводка месяца) — «Подать» не предлагаем. */
  submitPending?: boolean;
  canReviewApproval: boolean;
  comment: string;
  compact: boolean;
  startDate: string;
  endDate: string;
  loading: boolean;
  periodSubmittable: boolean;
  submitDisabledReason: string;
  showMemoToggle: boolean;
  memoOpen: boolean;
  /** Число служебок периода (с половинами и месяцем); 0 — без числа на кнопке. */
  memoCount: number;
  submitError: string | null;
  missingDays: IMissingDay[];
  onApprove: () => Promise<void>;
  onReject: () => Promise<void>;
  onSubmit: () => void;
  onRecall: () => void;
  onRecallApproved: () => void;
  onOpenPeriod: () => void;
  onClosePeriod: () => void;
  onToggleMemo: () => void;
  onCommentChange: (value: string) => void;
  onDismissError: () => void;
}

const ActiveCard: FC<IActiveCardProps> = ({
  approval,
  canSubmitDepartment,
  canRecallApproved,
  canToggleLock,
  periodUnlocked,
  periodActions,
  monthSummary = null,
  submitPending = false,
  canReviewApproval,
  comment,
  compact,
  startDate,
  endDate,
  loading,
  periodSubmittable,
  submitDisabledReason,
  showMemoToggle,
  memoOpen,
  memoCount,
  submitError,
  missingDays,
  onApprove,
  onReject,
  onSubmit,
  onRecall,
  onRecallApproved,
  onOpenPeriod,
  onClosePeriod,
  onToggleMemo,
  onCommentChange,
  onDismissError,
}) => {
  const status = approval?.status || 'draft';
  const [showComment, setShowComment] = useState(false);
  const [reviewCommentOpen, setReviewCommentOpen] = useState(false);
  const [errorOpen, setErrorOpen] = useState(false);
  const errorPopoverRef = useRef<HTMLDivElement | null>(null);
  const errorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const errorCloseTimer = useRef<number | null>(null);
  const submitLabel = status === 'returned' || status === 'rejected' ? 'Переподать' : 'Подать';
  const canShowSubmit = canSubmitDepartment && !monthSummary && !submitPending
    && (status === 'draft' || status === 'rejected' || status === 'returned');
  // Компактный блок «Весь месяц» без подачи на 1–31 — сводный статус половин; действия — по точной подаче.
  const displayStatus = monthSummary ? monthSummary.status : status;
  const DisplayIcon = STATUS_ICONS[displayStatus];
  const displayWaiting = monthSummary ? monthSummary.waitingWeekends : isWaitingWeekends(approval);
  const reviewComment = approval?.review_comment ?? '';
  const hasError = !!submitError || missingDays.length > 0;

  const clearErrorCloseTimer = (): void => {
    if (errorCloseTimer.current !== null) {
      window.clearTimeout(errorCloseTimer.current);
      errorCloseTimer.current = null;
    }
  };
  const openErrorPopover = (): void => {
    clearErrorCloseTimer();
    setErrorOpen(true);
  };
  const scheduleCloseErrorPopover = (): void => {
    clearErrorCloseTimer();
    errorCloseTimer.current = window.setTimeout(() => {
      setErrorOpen(false);
      errorCloseTimer.current = null;
    }, 150);
  };

  useEffect(() => () => clearErrorCloseTimer(), []);

  useEffect(() => {
    if (!errorOpen) return;
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setErrorOpen(false);
    };
    const handlePointer = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (errorPopoverRef.current?.contains(target as Node)) return;
      if (errorTriggerRef.current?.contains(target as Node)) return;
      setErrorOpen(false);
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handlePointer);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handlePointer);
    };
  }, [errorOpen]);

  return (
    <div className={`ts-approval-card${compact ? ' ts-approval-card--compact' : ''}`}>
      {compact && (
        <div className="ts-approval-card-info">
          <strong className="ts-approval-period">
            {formatTimesheetRangeLabel(startDate, endDate)}
          </strong>
          {displayWaiting ? (
            <span
              className="ts-approval-status ts-approval-status--waiting"
              title={monthSummary ? undefined : formatPendingDecisions(approval?.pending_decisions ?? [])}
            >
              <DisplayIcon size={14} /> {PENDING_WEEKENDS_LABEL}
            </span>
          ) : (
            <span className="ts-approval-status" style={{ color: STATUS_COLORS[displayStatus] }}>
              <DisplayIcon size={14} /> {APPROVAL_STATUS_LABELS[displayStatus]}
            </span>
          )}
        </div>
      )}

      {canShowSubmit && (
        <div className="ts-btn-split">
          <button
            className="ts-btn ts-btn-split-main"
            onClick={onSubmit}
            disabled={loading}
            type="button"
            title={periodSubmittable ? undefined : submitDisabledReason}
          >
            <Send size={14} /> {submitLabel}
          </button>
          {hasError && (
            <button
              ref={errorTriggerRef}
              type="button"
              className={`ts-btn ts-btn-split-toggle ts-approval-submit-error-trigger${errorOpen ? ' ts-btn-split-toggle--open' : ''}`}
              onClick={() => setErrorOpen(v => !v)}
              onMouseEnter={openErrorPopover}
              onMouseLeave={scheduleCloseErrorPopover}
              onFocus={openErrorPopover}
              onBlur={scheduleCloseErrorPopover}
              aria-label="Показать причины, почему подача невозможна"
              aria-expanded={errorOpen}
            >
              <HelpCircle size={14} />
            </button>
          )}
          {reviewComment && (
            <button
              type="button"
              className={`ts-btn ts-btn-split-toggle${reviewCommentOpen ? ' ts-btn-split-toggle--open' : ''}`}
              onClick={() => setReviewCommentOpen(v => !v)}
              title={reviewComment}
              aria-label="Комментарий проверяющего"
              aria-expanded={reviewCommentOpen}
            >
              <MessageSquare size={14} />
            </button>
          )}
          {showMemoToggle && (
            <button
              className={`ts-btn ts-btn-split-toggle${memoOpen ? ' ts-btn-split-toggle--open' : ''}`}
              onClick={onToggleMemo}
              type="button"
              aria-label={memoCount > 0
                ? `Открыть служебные записки о работе в выходные: ${memoCount}`
                : 'Открыть служебную записку о работе в выходные'}
              aria-expanded={memoOpen}
              title={memoCount > 0 ? `Служебки периода: ${memoCount}` : 'Служебная записка о работе в выходные'}
            >
              {memoCount > 0 && <span className="ts-memo-count">{memoCount}</span>}
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      )}
      {/* Просмотр файлов после подачи (submitted/approved): сплит-группа скрыта, нужен отдельный тоггл. */}
      {showMemoToggle && !canShowSubmit && (
        <button
          className={`ts-btn${memoOpen ? ' ts-btn-split-toggle--open' : ''}`}
          onClick={onToggleMemo}
          type="button"
          aria-label="Показать файлы табеля"
          aria-expanded={memoOpen}
          title="Файлы, приложенные к табелю и корректировкам"
        >
          <FileText size={14} /> {memoCount > 0 ? `Файлы табеля · ${memoCount}` : 'Файлы табеля'}
        </button>
      )}
      {reviewComment && reviewCommentOpen && (
        <div className="ts-approval-comment-preview" style={{ whiteSpace: 'pre-wrap' }}>
          {reviewComment}
        </div>
      )}

      {hasError && errorOpen && (
        <div
          ref={errorPopoverRef}
          className="ts-approval-submit-error-popover"
          role="dialog"
          aria-label="Причины, почему подача невозможна"
          onMouseEnter={openErrorPopover}
          onMouseLeave={scheduleCloseErrorPopover}
        >
          <div className="ts-approval-submit-error-header">
            <AlertCircle size={14} />
            <span>{submitError || 'Подача невозможна'}</span>
            <button
              type="button"
              className="ts-approval-submit-error-close"
              onClick={() => {
                setErrorOpen(false);
                onDismissError();
              }}
              aria-label="Скрыть"
            >
              <X size={12} />
            </button>
          </div>
          {missingDays.length > 0 && (
            <ul className="ts-approval-submit-error-list">
              {missingDays.map((day, idx) => (
                <li key={`${day.employee_id}-${day.date}-${day.kind}-${idx}`}>
                  <strong>{formatDayLabel(day.date)}</strong>
                  {day.employee_name ? <span> • {day.employee_name}</span> : null}
                  <span className="ts-approval-submit-error-reason"> — {day.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {canSubmitDepartment && status === 'submitted' && (
        <button
          className="ts-btn"
          onClick={onRecall}
          disabled={loading}
          type="button"
          title="Отозвать поданный табель на доработку"
        >
          <RotateCcw size={14} /> Отозвать
        </button>
      )}

      {periodActions}

      {!periodActions && canToggleLock && (status === 'submitted' || status === 'approved') && !periodUnlocked && (
        <button
          className="ts-btn"
          onClick={onOpenPeriod}
          disabled={loading}
          type="button"
          title="Временно открыть период — руководители и табельщицы смогут внести правки"
        >
          <Unlock size={14} /> Открыть табель
        </button>
      )}

      {!periodActions && canToggleLock && periodUnlocked && (
        <button
          className="ts-btn ts-btn--primary"
          onClick={onClosePeriod}
          disabled={loading}
          type="button"
          title="Закрыть период — правки снова запрещены"
        >
          <Lock size={14} /> Закрыть табель
        </button>
      )}

      {canRecallApproved && status === 'approved' && (
        <button
          className="ts-btn"
          onClick={onRecallApproved}
          disabled={loading}
          type="button"
          title="Вернуть утверждённый табель на доработку для переподачи"
        >
          <RotateCcw size={14} /> Вернуть и переподать
        </button>
      )}

      {canReviewApproval && status === 'submitted' && (
        <>
          {showComment ? (
            <div className="ts-approval-actions">
              <input
                className="ts-approval-input"
                placeholder="Комментарий..."
                value={comment}
                onChange={e => onCommentChange(e.target.value)}
              />
              <button className="ts-btn ts-btn--success" onClick={onApprove} disabled={loading} type="button">
                <Check size={14} /> Утвердить
              </button>
              <button className="ts-btn ts-btn--danger" onClick={onReject} disabled={loading} type="button">
                <X size={14} /> Отклонить
              </button>
            </div>
          ) : (
            <div className="ts-approval-actions">
              <button className="ts-btn ts-btn--success" onClick={onApprove} disabled={loading} type="button">
                <Check size={14} /> Утвердить
              </button>
              <button
                className="ts-btn ts-btn--danger"
                onClick={() => setShowComment(true)}
                disabled={loading}
                type="button"
              >
                <X size={14} /> Отклонить
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

interface IWeekendMemoPopoverProps {
  uploadDisabled: boolean;
  loading: boolean;
  /** Только просмотр (после подачи): скрыть загрузку/удаление, оставить превью. */
  readOnly: boolean;
  /** Табель открыт «Открыть табель» — подсказка про правки вместо подачи. */
  periodUnlocked: boolean;
  /** Служебка обязательна для подачи (флаг роли); иначе файл — по желанию (админ, кадровый админ). */
  memoRequired: boolean;
  /** Корзина у файла (canDeleteApprovalMemo): в открытом табеле — только служебки после открытия. */
  canDeleteAttachment: (attachment: IApprovalAttachment) => boolean;
  errorText: string | null;
  attachments: IApprovalAttachment[];
  attachmentsLoading: boolean;
  deletingId: number | null;
  onUploadClick: () => void;
  onFileSelected: (event: React.ChangeEvent<HTMLInputElement>) => Promise<void>;
  onDeleteAttachment: (documentId: number) => void;
  onClose: () => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  /** Подпись периода у служебки другой подачи («Весь месяц» → «1–15 ноя»). */
  periodLabel: (attachment: IApprovalAttachment) => string | null;
}

const WeekendMemoPopover: FC<IWeekendMemoPopoverProps> = ({
  uploadDisabled,
  loading,
  readOnly,
  periodUnlocked,
  memoRequired,
  canDeleteAttachment,
  errorText,
  attachments,
  attachmentsLoading,
  deletingId,
  onUploadClick,
  onFileSelected,
  onDeleteAttachment,
  onClose,
  fileInputRef,
  periodLabel,
}) => {
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const loadUrl = async (att: IApprovalAttachment, d: 'inline' | 'attachment'): Promise<string> => {
    // Агрегатор отдаёт подписанные URL сразу; getAttachmentDownloadUrl на файлах
    // корректировок/заявлений вернёт 404, поэтому fallback — только при отсутствии прямого URL.
    const direct = d === 'inline' ? att.preview_url : att.download_url;
    if (direct) return direct;
    const { download_url } = await timesheetApprovalService.getAttachmentDownloadUrl(att.document_id, d);
    return download_url;
  };

  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    const handlePointer = (e: MouseEvent): void => {
      if (!popoverRef.current) return;
      if (popoverRef.current.contains(e.target as Node)) return;
      // Не закрывать если клик пришёлся на toggle-шеврон — он сам зарелейтил toggle
      const toggle = (e.target as HTMLElement | null)?.closest('.ts-btn-split-toggle');
      if (toggle) return;
      onClose();
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handlePointer);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handlePointer);
    };
  }, [onClose]);

  return (
    <div className="ts-memo-popover" role="dialog" aria-label="Прикрепить файл к табелю" ref={popoverRef}>
      <div className="ts-memo-popover-header">
        <div className="ts-memo-popover-title">
          <FileText size={14} /> {readOnly ? 'Файлы табеля' : 'Прикрепить файл к табелю'}
        </div>
        <button type="button" className="ts-memo-popover-close" onClick={onClose} aria-label="Закрыть">
          <X size={14} />
        </button>
      </div>

      <div className="ts-memo-popover-hint">
        {readOnly
          ? 'Файлы, приложенные к табелю и корректировкам за период.'
          : periodUnlocked
            ? 'Табель открыт для правок — можно приложить служебку.'
            : memoRequired
              ? 'В выбранном периоде есть работа в выходные/праздники. Приложите файл-подтверждение, чтобы подать табель.'
              : 'Можно приложить служебку или другой файл к табелю. Для подачи не обязательно.'}
      </div>

      {errorText && (
        <div className="ts-memo-popover-error">
          <AlertCircle size={12} /> {errorText}
        </div>
      )}

      {!readOnly && (
        <div className="ts-memo-popover-actions">
          <button
            type="button"
            className="ts-btn"
            onClick={onUploadClick}
            disabled={loading || uploadDisabled}
          >
            <Upload size={14} /> Прикрепить файл
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.xlsx"
            style={{ display: 'none' }}
            onChange={onFileSelected}
          />
        </div>
      )}

      <div className="ts-corr-attachments ts-corr-attachments--popover">
        <AttachmentList
          attachments={attachments}
          loading={attachmentsLoading}
          urlLoader={loadUrl}
          onDelete={readOnly ? undefined : onDeleteAttachment}
          // Удаление — только служебка в редактируемом окне; в открытом табеле — приложенная после
          // открытия. Файлы корректировок и заявлений управляются в своих местах, здесь read-only.
          canDelete={(att) => !readOnly && canDeleteAttachment(att)}
          deletingId={deletingId}
          periodLabel={periodLabel}
        />
      </div>

    </div>
  );
};

export const TimesheetApprovalBar: FC<IProps> = ({
  submissionMode,
  departmentId,
  startDate,
  endDate,
  compact = false,
  allowReview = true,
  submitProblems = [],
}) => {
  const { hasPermission, canViewPage, canEditPage, canManageAsHrAdmin, profile } = useAuth();
  const canSubmitDepartmentByRole = hasPermission('timesheet.workflow.submit');
  // Утверждённый период руководитель сам не переоткрывает — иначе он снимал бы
  // утверждение HR и правил закрытый табель. Остальным его возвращает кадровая
  // служба через «Согласования» → «Вернуть на доработку».
  const canRecallApproved = canSubmitDepartmentByRole
    && (profile?.is_admin === true || canManageAsHrAdmin('/timesheet-hr'));
  // Открыть/закрыть сданный период. Зеркалит серверный canToggleTimesheetLock:
  // отдельный ключ /timesheet/lock-toggle (гейт /timesheet-hr не подходит — у роли hr
  // этой страницы нет), плюс прежние админ и кадровая служба как fallback.
  const canToggleLock = profile?.is_admin === true
    || profile?.role_code === 'hr'
    || canEditPage('/timesheet/lock-toggle');
  const canReviewApproval = allowReview && hasPermission('timesheet.workflow.review');
  // Файлы табеля: роли со служебкой (для них она обязательна при подаче) плюс админ и кадровый админ —
  // им файл не обязателен, сервер проверяет служебку только по флагу роли.
  const weekendMemoEnabled = !!profile?.weekend_memo_required || canManageAsHrAdmin('/timesheet');

  // Блокировка периода подачи (зеркалит бэкенд). HR/админ и роли с timesheet_show_full_period
  // не привязаны к одному окну, но незавершённый период не подаёт никто — иначе замок
  // закрывает дни, которые ещё ведутся.
  const isHrOrAdmin = canViewPage('/timesheet-hr');
  const submissionExempt = isHrOrAdmin || !!profile?.timesheet_show_full_period;
  const periodSubmittable = submissionExempt
    ? isRangeWithinCompletedHalves({ startDate, endDate })
    : isAllowedSubmissionRange({ startDate, endDate });
  const allowedHalf = getAllowedSubmissionHalf();
  const allowedRange = getHalfRange(allowedHalf.year, allowedHalf.month, allowedHalf.half);
  const allowedLabel = formatTimesheetRangeLabel(allowedRange.startDate, allowedRange.endDate);
  const submitDisabledReason = submissionExempt
    ? `Диапазон должен состоять из завершённых расчётных полупериодов и быть выровнен по границам 1/16 и 15/последний день месяца. Последний завершённый период — ${allowedLabel}.`
    : `Подача доступна только за ${allowedLabel} — последний завершённый период. За «Весь месяц» подача недоступна.`;
  const queryClient = useQueryClient();
  const toast = useToast();
  const isPersonal = submissionMode === 'personal';
  const submissionTarget = isPersonal
    ? ({ mode: 'personal' } as const)
    : ({ mode: 'department', department_id: departmentId } as const);
  const activeStatus = useTimesheetApprovalStatus(submissionMode, departmentId, startDate, endDate);
  // «Весь месяц»: подачи обычно по половинам, точной на 1–31 нет. Сводка половин — только по свежему ответу
  // ЭТОГО отдела (placeholder прошлого отдела не годится), пока её нет — «Подать» не предлагаем.
  const monthKey = startDate.slice(0, 7);
  const isFullMonthRange = (() => {
    const [year, month] = monthKey.split('-').map(Number);
    if (!year || !month) return false;
    const full = getHalfRange(year, month, 'FULL');
    return startDate === full.startDate && endDate === full.endDate;
  })();
  const exactApproval = activeStatus.isSuccess ? (activeStatus.data?.approval ?? null) : null;
  const monthApprovals = useTimesheetDepartmentApprovals(
    submissionMode,
    departmentId,
    monthKey,
    isFullMonthRange && activeStatus.isSuccess && !exactApproval,
  );
  const monthReady = monthApprovals.isSuccess && !monthApprovals.isPlaceholderData;
  const monthSummaryRaw = isFullMonthRange && activeStatus.isSuccess && !exactApproval && monthReady
    ? summarizeMonthHalves({ startDate, endDate, approvals: monthApprovals.data ?? [] })
    : null;
  const monthSummary = monthSummaryRaw?.hasApprovals ? monthSummaryRaw : null;
  const submitPending = isFullMonthRange && (!activeStatus.isSuccess || (!exactApproval && !monthReady));
  // Право на страницу даёт кнопку, право на ОТДЕЛ — сервер (meta.can_write).
  // Fail-closed: пока статус не загружен, действий по отделу не предлагаем.
  const canWriteDepartment = isPersonal || activeStatus.data?.can_write === true;
  const canSubmitDepartment = canSubmitDepartmentByRole && canWriteDepartment;
  const [loading, setLoading] = useState(false);
  const [comment, setComment] = useState('');
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [missingDays, setMissingDays] = useState<IMissingDay[]>([]);
  const [memoRequired, setMemoRequired] = useState(false);
  const [memoOpen, setMemoOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [recallApprovedConfirmOpen, setRecallApprovedConfirmOpen] = useState(false);
  const recallApprovedOverlayHandlers = useOverlayDismiss(() => setRecallApprovedConfirmOpen(false));
  const [openPeriodConfirmOpen, setOpenPeriodConfirmOpen] = useState(false);
  const [openPeriodReason, setOpenPeriodReason] = useState('');
  const openPeriodOverlayHandlers = useOverlayDismiss(() => setOpenPeriodConfirmOpen(false));
  const [closePeriodConfirmOpen, setClosePeriodConfirmOpen] = useState(false);
  const closePeriodOverlayHandlers = useOverlayDismiss(() => setClosePeriodConfirmOpen(false));
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const memoFileInputRef = useRef<HTMLInputElement>(null);

  // Просмотр файлов (служебка + файлы корректировок) — на любом статусе для роли с доступом.
  const memoViewAllowed = weekendMemoEnabled && canSubmitDepartment;
  const attachmentsKey = ['timesheet-approval-attachments', submissionMode, departmentId, startDate, endDate];
  const attachmentsQuery = useQuery({
    queryKey: attachmentsKey,
    queryFn: () => timesheetApprovalService.listAttachments({
      target: submissionTarget,
      start_date: startDate,
      end_date: endDate,
    }),
    enabled: memoOpen && (isPersonal || !!departmentId),
    staleTime: 30_000,
  });
  // Число служебок на кнопке — сразу, без открытия окна; те же подачи периода, что в списке.
  const memoCountKey = ['timesheet-approval-attachments-count', submissionMode, departmentId, startDate, endDate];
  const memoCountQuery = useQuery({
    queryKey: memoCountKey,
    queryFn: () => timesheetApprovalService.countAttachments({
      target: submissionTarget,
      start_date: startDate,
      end_date: endDate,
    }),
    enabled: memoViewAllowed && (isPersonal || !!departmentId),
    staleTime: 30_000,
  });
  const refreshMemoLists = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: attachmentsKey }),
    queryClient.invalidateQueries({ queryKey: memoCountKey }),
    queryClient.invalidateQueries({ queryKey: ['timesheet-memo-groups'] }),
  ]);
  // Служебка другой подачи периода: «Весь месяц» показывает служебки половин, половина — месяца.
  const memoPeriodLabel = (att: IApprovalAttachment): string | null => (
    att.kind === 'weekend_memo' && att.approval_start_date && att.approval_end_date
      && (att.approval_start_date !== startDate || att.approval_end_date !== endDate)
      ? formatTimesheetRangeLabel(att.approval_start_date, att.approval_end_date)
      : null
  );

  const invalidate = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['timesheet-approval'] }),
    queryClient.invalidateQueries({ queryKey: ['timesheet-overview'] }),
    queryClient.invalidateQueries({ queryKey: ['timesheet-page'] }),
    // Подача переносит служебки пересекающихся черновиков в поданную строку — список, число и
    // блок «Служебки» перечитываются вместе со статусом.
    queryClient.invalidateQueries({ queryKey: ['timesheet-approval-attachments'] }),
    queryClient.invalidateQueries({ queryKey: ['timesheet-approval-attachments-count'] }),
    queryClient.invalidateQueries({ queryKey: ['timesheet-memo-groups'] }),
  ]);

  const runAction = async (action: () => Promise<void>) => {
    setLoading(true);
    try {
      await action();
      await invalidate();
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async () => {
    if (!isPersonal && !departmentId) return;
    setSubmitError(null);
    setMissingDays([]);
    setMemoRequired(false);
    setLoading(true);
    try {
      await timesheetApprovalService.submit(submissionTarget, startDate, endDate);
      await invalidate();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CORRECTION_VALIDATION_FAILED') {
        const days = (err.details?.missing_days as IMissingDay[] | undefined) ?? [];
        setMissingDays(days);
        setSubmitError(err.message);
      } else if (err instanceof ApiError && err.code === 'WEEKEND_MEMO_REQUIRED') {
        setMemoRequired(true);
        setSubmitError(err.message);
        setMemoOpen(true);
      } else if (err instanceof ApiError && err.code === 'SUBMISSION_PERIOD_LOCKED') {
        setSubmitError(err.message);
      } else {
        const message = err instanceof Error ? err.message : 'Ошибка подачи табеля';
        setSubmitError(message);
      }
    } finally {
      setLoading(false);
      setConfirmOpen(false);
    }
  };

  const handleRecall = async () => {
    if (!isPersonal && !departmentId) return;
    setSubmitError(null);
    setMissingDays([]);
    setMemoRequired(false);
    // Guard от race condition: кнопка Recall могла остаться видна из устаревшего
    // кэша, пока статус на бэке уже rejected/returned. Не дёргаем API впустую —
    // показываем ошибку и инвалидируем, чтобы кнопка пропала. Отзыв разрешён из
    // submitted (обычный) и approved (руководитель возвращает на переподачу).
    const currentStatus = activeStatus.data?.approval?.status;
    if (currentStatus && currentStatus !== 'submitted' && currentStatus !== 'approved') {
      setSubmitError('Табель уже рассмотрен — обновляем статус.');
      await invalidate();
      return;
    }
    setLoading(true);
    try {
      await timesheetApprovalService.recall(submissionTarget, startDate, endDate);
    } catch (err) {
      // 409 = табель уже не в статусе «подан» (отозван/рассмотрен в другой вкладке
      // или повторный клик). Глотать ошибку нельзя — иначе кнопка «не реагирует».
      if (err instanceof ApiError && err.status === 409) {
        toast.error('Табель уже отозван или рассмотрен — статус обновлён');
      } else {
        toast.error(err instanceof Error ? err.message : 'Ошибка отзыва табеля');
      }
    } finally {
      await invalidate();
      setLoading(false);
    }
  };

  /**
   * Открыть период: замок снимается, статус подачи не меняется. Ошибки показываем тостом —
   * 409 приходит, если период уже открыт или его успели перевести в другой статус.
   */
  const handleOpenPeriod = async (reason: string) => {
    const approvalId = activeStatus.data?.approval?.id;
    if (!approvalId) return;
    setLoading(true);
    try {
      await timesheetApprovalService.openPeriod(approvalId, reason.trim() || null);
      toast.success('Табель открыт для правок');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.error(err.message || 'Состояние периода изменилось — статус обновлён');
      } else {
        toast.error(err instanceof Error ? err.message : 'Ошибка открытия табеля');
      }
    } finally {
      setOpenPeriodReason('');
      await invalidate();
      setLoading(false);
    }
  };

  const handleClosePeriod = async () => {
    const approvalId = activeStatus.data?.approval?.id;
    if (!approvalId) return;
    setLoading(true);
    try {
      await timesheetApprovalService.closePeriod(approvalId);
      toast.success('Табель закрыт — правки запрещены');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.error(err.message || 'Период уже закрыт — статус обновлён');
      } else {
        toast.error(err instanceof Error ? err.message : 'Ошибка закрытия табеля');
      }
    } finally {
      await invalidate();
      setLoading(false);
    }
  };

  const handleUploadMemoClick = () => memoFileInputRef.current?.click();

  const handleMemoFileSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || (!isPersonal && !departmentId)) return;
    setLoading(true);
    setSubmitError(null);
    try {
      await timesheetApprovalService.uploadAttachment({
        target: submissionTarget,
        start_date: startDate,
        end_date: endDate,
        file,
      });
      setMemoRequired(false);
      await refreshMemoLists();
      await invalidate();
      toast.success('Файл прикреплён');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка загрузки служебки';
      setSubmitError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteAttachment = async (documentId: number) => {
    setDeletingId(documentId);
    try {
      await timesheetApprovalService.deleteAttachment(documentId);
      await refreshMemoLists();
      toast.success('Файл удалён');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Ошибка удаления файла');
    } finally {
      setDeletingId(null);
    }
  };

  const handleApprove = async () => {
    const approval = activeStatus.data?.approval ?? null;
    if (!approval) return;
    await runAction(async () => {
      await timesheetApprovalService.approve(approval.id, comment || undefined);
      setComment('');
    });
  };

  const handleReject = async () => {
    const approval = activeStatus.data?.approval ?? null;
    if (!approval) return;
    await runAction(async () => {
      await timesheetApprovalService.reject(approval.id, comment || undefined);
      setComment('');
    });
  };

  const dismissMissing = () => {
    setMissingDays([]);
    setSubmitError(null);
    setMemoRequired(false);
  };

  const activeApproval = activeStatus.data?.approval ?? null;
  // Загрузка/удаление служебки — в редактируемом окне или в табеле, открытом «Открыть табель».
  // «Весь месяц» — только просмотр: файл относится к половине.
  const memoSectionAllowed = weekendMemoEnabled && canSubmitDepartment && !monthSummary
    && isApprovalMemoEditable(activeApproval);
  const memoErrorText = memoRequired ? submitError : null;

  return (
    <div className={`ts-approval-bar${compact ? ' ts-approval-bar--compact' : ''}`}>
      <div className="ts-approval-title">
        {compact ? 'Согласование диапазона' : 'Согласование табеля'}
      </div>
      <div className="ts-approval-card-wrap">
        <ActiveCard
          approval={activeStatus.data?.approval ?? null}
          canSubmitDepartment={canSubmitDepartment}
          canRecallApproved={canRecallApproved}
          canToggleLock={canToggleLock}
          periodUnlocked={!!activeStatus.data?.approval?.unlocked_at}
          periodActions={!isPersonal && departmentId && canToggleLock ? (
            <TimesheetDepartmentPeriodActions departmentId={departmentId} startDate={startDate} endDate={endDate} />
          ) : undefined}
          monthSummary={monthSummary}
          submitPending={submitPending}
          canReviewApproval={canReviewApproval}
          comment={comment}
          compact={compact}
          startDate={startDate}
          endDate={endDate}
          loading={loading}
          periodSubmittable={periodSubmittable}
          submitDisabledReason={submitDisabledReason}
          showMemoToggle={memoViewAllowed && !submitPending}
          memoOpen={memoOpen}
          memoCount={memoCountQuery.data ?? 0}
          submitError={memoRequired ? null : submitError}
          missingDays={memoRequired ? [] : missingDays}
          onApprove={handleApprove}
          onReject={handleReject}
          onSubmit={() => {
            if (!periodSubmittable) {
              setSubmitError(submitDisabledReason);
              return;
            }
            setConfirmOpen(true);
          }}
          onRecall={handleRecall}
          onRecallApproved={() => setRecallApprovedConfirmOpen(true)}
          onOpenPeriod={() => setOpenPeriodConfirmOpen(true)}
          onClosePeriod={() => setClosePeriodConfirmOpen(true)}
          onToggleMemo={() => setMemoOpen(o => !o)}
          onCommentChange={setComment}
          onDismissError={dismissMissing}
        />
        <TimesheetSubmitConfirmModal
          open={confirmOpen}
          period={formatTimesheetRangeLabel(startDate, endDate)}
          problems={submitProblems}
          loading={loading}
          onConfirm={handleSubmit}
          onClose={() => setConfirmOpen(false)}
        />
        {recallApprovedConfirmOpen && (
          <div className="ts-exclude-modal-overlay" {...recallApprovedOverlayHandlers}>
            <div className="ts-exclude-modal" onClick={e => e.stopPropagation()}>
              <div className="ts-exclude-modal-header">
                <h3>Вернуть утверждённый табель?</h3>
                <button
                  type="button"
                  className="ts-exclude-modal-close"
                  onClick={() => setRecallApprovedConfirmOpen(false)}
                  disabled={loading}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="ts-exclude-modal-body">
                <p>
                  Табель за {formatTimesheetRangeLabel(startDate, endDate)} уже утверждён.
                  Возврат снимет утверждение и вернёт его в черновик для переподачи.
                  Проверяющий получит уведомление.
                </p>
              </div>
              <div className="ts-exclude-modal-footer">
                <button
                  type="button"
                  className="ts-exclude-modal-cancel"
                  onClick={() => setRecallApprovedConfirmOpen(false)}
                  disabled={loading}
                >
                  Отмена
                </button>
                <button
                  type="button"
                  className="ts-exclude-modal-confirm"
                  onClick={async () => {
                    setRecallApprovedConfirmOpen(false);
                    await handleRecall();
                  }}
                  disabled={loading}
                >
                  <RotateCcw size={14} /> Вернуть и переподать
                </button>
              </div>
            </div>
          </div>
        )}
        {openPeriodConfirmOpen && (
          <div className="ts-exclude-modal-overlay" {...openPeriodOverlayHandlers}>
            <div className="ts-exclude-modal" onClick={e => e.stopPropagation()}>
              <div className="ts-exclude-modal-header">
                <h3>Открыть табель для правок?</h3>
                <button
                  type="button"
                  className="ts-exclude-modal-close"
                  onClick={() => setOpenPeriodConfirmOpen(false)}
                  disabled={loading}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="ts-exclude-modal-body">
                <p>
                  Табель за {formatTimesheetRangeLabel(startDate, endDate)} будет временно открыт:
                  руководители и табельщицы смогут вносить корректировки. Статус согласования
                  не изменится. Не забудьте закрыть период после правок.
                </p>
                <textarea
                  className="ts-approval-input"
                  placeholder="Причина открытия (необязательно)"
                  maxLength={500}
                  rows={2}
                  value={openPeriodReason}
                  onChange={e => setOpenPeriodReason(e.target.value)}
                  disabled={loading}
                />
              </div>
              <div className="ts-exclude-modal-footer">
                <button
                  type="button"
                  className="ts-exclude-modal-cancel"
                  onClick={() => setOpenPeriodConfirmOpen(false)}
                  disabled={loading}
                >
                  Отмена
                </button>
                <button
                  type="button"
                  className="ts-exclude-modal-confirm"
                  onClick={async () => {
                    setOpenPeriodConfirmOpen(false);
                    await handleOpenPeriod(openPeriodReason);
                  }}
                  disabled={loading}
                >
                  <Unlock size={14} /> Открыть табель
                </button>
              </div>
            </div>
          </div>
        )}
        {closePeriodConfirmOpen && (
          <div className="ts-exclude-modal-overlay" {...closePeriodOverlayHandlers}>
            <div className="ts-exclude-modal" onClick={e => e.stopPropagation()}>
              <div className="ts-exclude-modal-header">
                <h3>Закрыть табель?</h3>
                <button
                  type="button"
                  className="ts-exclude-modal-close"
                  onClick={() => setClosePeriodConfirmOpen(false)}
                  disabled={loading}
                >
                  <X size={18} />
                </button>
              </div>
              <div className="ts-exclude-modal-body">
                <p>
                  Табель за {formatTimesheetRangeLabel(startDate, endDate)} снова будет закрыт:
                  корректировки и правки станут недоступны всем, кроме администратора.
                </p>
              </div>
              <div className="ts-exclude-modal-footer">
                <button
                  type="button"
                  className="ts-exclude-modal-cancel"
                  onClick={() => setClosePeriodConfirmOpen(false)}
                  disabled={loading}
                >
                  Отмена
                </button>
                <button
                  type="button"
                  className="ts-exclude-modal-confirm"
                  onClick={async () => {
                    setClosePeriodConfirmOpen(false);
                    await handleClosePeriod();
                  }}
                  disabled={loading}
                >
                  <Lock size={14} /> Закрыть табель
                </button>
              </div>
            </div>
          </div>
        )}
        {memoOpen && memoViewAllowed && (
          <WeekendMemoPopover
            uploadDisabled={!isPersonal && !departmentId}
            loading={loading}
            readOnly={!memoSectionAllowed}
            periodUnlocked={isApprovalOpenedForEdits(activeApproval)}
            memoRequired={!!profile?.weekend_memo_required}
            canDeleteAttachment={att => canDeleteApprovalMemo(activeApproval, att)}
            errorText={memoErrorText}
            attachments={attachmentsQuery.data ?? []}
            attachmentsLoading={attachmentsQuery.isLoading}
            deletingId={deletingId}
            onUploadClick={handleUploadMemoClick}
            onFileSelected={handleMemoFileSelected}
            onDeleteAttachment={handleDeleteAttachment}
            onClose={() => setMemoOpen(false)}
            fileInputRef={memoFileInputRef}
            periodLabel={memoPeriodLabel}
          />
        )}
      </div>
    </div>
  );
};
