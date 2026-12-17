import { type FC, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Paperclip, Trash2, Upload, Eye, Download, FileText } from 'lucide-react';
import {
  correctionAttachmentsService,
  invalidateCorrectionFileQueries,
  type ICorrectionAttachment,
} from '../../services/correctionAttachmentsService';
import { FilePreviewModal } from '../documents/FilePreviewModal';
import { displayFileName } from '../../utils/fileNameDisplay';

interface IBaseProps {
  /**
   * modal — drop-zone + список (внутри основной модалки корректировки);
   * popover — компактный список без drop-zone (для всплывающей подсказки в списке).
   */
  variant: 'modal' | 'popover';
  /** Разрешена ли загрузка/удаление (зависит от прав родителя). */
  canEdit?: boolean;
}

interface IAdjustmentProps extends IBaseProps {
  /** Файлы одной корректировки. */
  adjustmentId: number;
  day?: undefined;
  allowDelete?: undefined;
}

interface IDayProps extends IBaseProps {
  adjustmentId?: undefined;
  /** Окно дня: файлы всех корректировок дня сотрудника. */
  day: { employeeId: number; workDate: string };
  /** 🗑 у файла, который сервер разрешил убрать, — файл уходит со всех своих дней. */
  allowDelete?: boolean;
}

type IProps = IAdjustmentProps | IDayProps;

const MAX_BYTES = 25 * 1024 * 1024;

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
};

/** «к 1 дню», «к 21 дню», «к 11 дням», «к 32 дням». */
const toDaysDative = (count: number): string => (
  count % 10 === 1 && count % 100 !== 11 ? `${count} дню` : `${count} дням`
);

export const CorrectionAttachments: FC<IProps> = ({ adjustmentId, day, variant, canEdit = true, allowDelete = false }) => {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<ICorrectionAttachment | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const queryKey = day
    ? ['correction-day-attachments', day.employeeId, day.workDate]
    : ['correction-attachments', adjustmentId];
  // В окне дня загрузки нет: файл к нескольким дням — «Приложить файл» режима корректировок.
  const canUpload = canEdit && adjustmentId != null;

  const { data: items = [], isLoading, error: loadError } = useQuery({
    queryKey,
    queryFn: () => (day
      ? correctionAttachmentsService.listForDay(day.employeeId, day.workDate)
      : correctionAttachmentsService.list(adjustmentId!)),
    staleTime: 30_000,
  });

  const uploadMutation = useMutation({
    mutationFn: (file: File) => correctionAttachmentsService.upload(adjustmentId!, file),
    onSuccess: () => {
      setUploadError(null);
      void invalidateCorrectionFileQueries(queryClient);
    },
    onError: (err: unknown) => setUploadError(err instanceof Error ? err.message : 'Ошибка загрузки'),
  });

  const deleteMutation = useMutation({
    mutationFn: (item: ICorrectionAttachment) => (day
      ? correctionAttachmentsService.removeFromAllDays(item.id, item.linked_days ?? 0)
      : correctionAttachmentsService.remove(adjustmentId!, item.id)),
    onSuccess: () => {
      setActionError(null);
      void invalidateCorrectionFileQueries(queryClient);
    },
    onError: (err: unknown) => {
      setActionError(err instanceof Error ? err.message : 'Не удалось убрать файл');
      // Файл мог измениться (приложили к другим дням, подали период) — показать, как сейчас.
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      if (file.size > MAX_BYTES) {
        setUploadError(`Файл «${file.name}» больше 25 МБ`);
        continue;
      }
      uploadMutation.mutate(file);
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const canDeleteItem = (item: ICorrectionAttachment): boolean => {
    if (item.source !== 'adjustment') return false;
    if (day) return allowDelete && item.can_delete === true && (item.linked_days ?? 0) > 0;
    return canEdit;
  };

  const handleDelete = (item: ICorrectionAttachment) => {
    if (!canDeleteItem(item)) return;
    const linkedDays = item.linked_days ?? 0;
    const question = day && linkedDays > 1
      ? `Файл «${item.original_name}» приложен к ${toDaysDative(linkedDays)}`
        + `${(item.linked_employees ?? 1) > 1 ? ` (${item.linked_employees} сотр.)` : ''} — убрать со всех?`
      : `Удалить файл «${item.original_name}»?`;
    if (!window.confirm(question)) return;
    deleteMutation.mutate(item);
  };

  // Пустую панель не показываем тем, кто не может прикреплять (просмотрщик без файлов) —
  // иначе висел бесполезный заголовок «Файлы корректировки» без содержимого.
  if (!isLoading && items.length === 0 && !canUpload) {
    return null;
  }

  return (
    <div className={`ts-corr-attachments ts-corr-attachments--${variant}`}>
      {variant === 'modal' && (
        <div className="ts-corr-attachments__header">
          <Paperclip size={14} />
          <span>Файлы корректировки</span>
        </div>
      )}

      {isLoading && <div className="ts-corr-attachments__empty">Загрузка…</div>}
      {loadError instanceof Error && (
        <div className="ts-corr-attachments__error">{loadError.message}</div>
      )}

      {items.length > 0 && (
        <ul className="ts-corr-attachments__list">
          {items.map(item => {
            const isLeaveRequest = item.source === 'leave_request';
            const shownName = displayFileName(item.original_name);
            return (
              <li key={item.id} className="ts-corr-attachments__item">
                <FileText size={14} className="ts-corr-attachments__icon" />
                <span
                  className="ts-corr-attachments__name"
                  title={`${item.original_name} · ${formatSize(item.file_size)}${isLeaveRequest ? ' · из заявки' : ''}`}
                >
                  {shownName}
                </span>
                <span className="ts-corr-attachments__meta">{formatSize(item.file_size)}</span>
                {isLeaveRequest && (
                  <span className="ts-corr-attachments__tag" title="Файл прикреплён в исходной заявке">
                    заявка
                  </span>
                )}
                <button
                  type="button"
                  className="ts-corr-attachments__btn"
                  onClick={() => setPreview(item)}
                  title="Открыть файл"
                  aria-label="Открыть файл"
                >
                  <Eye size={14} />
                </button>
                <a
                  className="ts-corr-attachments__btn"
                  href={item.download_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Скачать файл"
                  aria-label="Скачать файл"
                >
                  <Download size={14} />
                </a>
                {canDeleteItem(item) && (
                  <button
                    type="button"
                    className="ts-corr-attachments__btn ts-corr-attachments__btn--danger"
                    onClick={() => handleDelete(item)}
                    title={day && (item.linked_days ?? 0) > 1 ? 'Убрать файл со всех дней' : 'Удалить файл'}
                    aria-label="Удалить файл"
                    disabled={deleteMutation.isPending}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {actionError && <div className="ts-corr-attachments__error">{actionError}</div>}

      {canUpload && variant !== 'popover' && (
        <div className="ts-corr-attachments__upload">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={e => handleFiles(e.target.files)}
            aria-label="Прикрепить файлы"
          />
          <button
            type="button"
            className="ts-btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploadMutation.isPending}
          >
            <Upload size={14} /> {uploadMutation.isPending ? 'Загрузка…' : 'Прикрепить'}
          </button>
          {uploadError && <span className="ts-corr-attachments__error">{uploadError}</span>}
        </div>
      )}

      {preview && (
        <FilePreviewModal
          fileName={preview.original_name}
          mimeType={preview.mime_type}
          urlLoader={async (d) => (d === 'inline' ? preview.preview_url : preview.download_url)}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
};
