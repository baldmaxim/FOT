import { type FC, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { RegistryFormModal } from '../ui/registry/RegistryFormModal';
import { RegistryBatchLayout } from '../ui/registry/RegistryBatchLayout';
import { StagedCorrectionAttachments } from './StagedCorrectionAttachments';
import {
  correctionAttachmentsService,
  invalidateCorrectionFileQueries,
  type CorrectionFileTarget,
} from '../../services/correctionAttachmentsService';
import { formatDayRanges, formatDaysCount, groupBulkAttachDays, type IBulkAttachDay } from '../../utils/bulkAttachDays';
import styles from './TimesheetBulkAttachModal.module.css';

type FileResult =
  | { ok: true; attachedDays: number; skippedDays: number }
  | { ok: false; error: string };

export interface IBulkAttachSummary {
  files: number;
  attachedDays: number;
  skippedDays: number;
}

interface IProps {
  /** Куда: выделенные дни (все корректировки дня) или точные корректировки после «Внести корректировку». */
  target: CorrectionFileTarget;
  /** Дни для списка справа. */
  days: IBulkAttachDay[];
  /** Файлы, которые не приложились при «Внести корректировку». */
  initialFiles?: File[];
  /** Пояснение над файлами (досылка после «Внести корректировку»). */
  intro?: string;
  onClose: () => void;
  /** Все файлы приложены — родитель показывает итог и сбрасывает выделение. */
  onAttached: (summary: IBulkAttachSummary) => void;
}

/**
 * «Приложить файл» режима корректировок: один файл — один документ на все выделенные дни всех
 * сотрудников; дни без корректировки пропускаются. Каждый файл — свой запрос: у неприложенного ✗ и
 * «Повторить» досылает только его.
 */
export const TimesheetBulkAttachModal: FC<IProps> = ({ target, days, initialFiles, intro, onClose, onAttached }) => {
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<File[]>(() => initialFiles ?? []);
  const [results, setResults] = useState<Map<File, FileResult>>(() => new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groups = useMemo(() => groupBulkAttachDays(days), [days]);
  const attachableDays = days.filter(day => day.hasCorrection).length;
  const skippedDays = days.length - attachableDays;
  const hasFailed = files.some(file => results.get(file)?.ok === false);
  const pendingFiles = files.filter(file => results.get(file)?.ok !== true);

  const handleSubmit = async (requestClose: () => void) => {
    if (files.length === 0) {
      setError('Выберите файл');
      return;
    }
    if (pendingFiles.length === 0) {
      requestClose();
      return;
    }
    setSaving(true);
    setError(null);
    const next = new Map(results);
    let anySaved = false;
    // По одному: файл не дробится на сотрудников, а N файлов сразу — лишняя нагрузка на загрузку в хранилище.
    for (const file of pendingFiles) {
      try {
        const result = await correctionAttachmentsService.uploadForTarget(target, file);
        next.set(file, { ok: true, attachedDays: result.attached_days, skippedDays: result.skipped_days });
        anySaved = true;
      } catch (err) {
        next.set(file, { ok: false, error: err instanceof Error ? err.message : 'Не удалось приложить файл' });
      }
      setResults(new Map(next));
    }
    setSaving(false);
    if (anySaved) void invalidateCorrectionFileQueries(queryClient);

    const failed = files.filter(file => next.get(file)?.ok !== true);
    if (failed.length === 0) {
      const saved = files.map(file => next.get(file)).filter((item): item is Extract<FileResult, { ok: true }> => item?.ok === true);
      onAttached({
        files: files.length,
        attachedDays: Math.max(0, ...saved.map(item => item.attachedDays)),
        skippedDays: Math.max(0, ...saved.map(item => item.skippedDays)),
      });
      requestClose();
      return;
    }
    setError(failed
      .map(file => {
        const result = next.get(file);
        return `«${file.name}»: ${result?.ok === false ? result.error : 'не приложен'}`;
      })
      .join('; '));
  };

  const renderStatus = (file: File) => {
    const result = results.get(file);
    if (!result) return null;
    return result.ok ? (
      <span className={styles.ok} title={`Приложен: ${formatDaysCount(result.attachedDays)}`} aria-label="Приложен">
        <Check size={14} aria-hidden="true" />
      </span>
    ) : (
      <span className={styles.fail} title={result.error} aria-label="Не приложен">
        <X size={14} aria-hidden="true" />
      </span>
    );
  };

  return (
    <RegistryFormModal
      title="Приложить файл"
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error}
      submitLabel={hasFailed ? 'Повторить' : 'Приложить'}
      submitDisabled={attachableDays === 0}
      wide
    >
      <RegistryBatchLayout
        search={(
          <>
            {intro && <p className={styles.intro}>{intro}</p>}
            <StagedCorrectionAttachments
              files={files}
              onChange={setFiles}
              renderStatus={renderStatus}
              canRemove={file => results.get(file)?.ok !== true}
              disabled={saving}
            />
          </>
        )}
        fields={null}
        picked={(
          <div className={styles.days}>
            <p className={styles.title}>
              Выбрано: {formatDaysCount(days.length)}
              {skippedDays > 0 && <span className={styles.skippedCount}> · пропуск: {formatDaysCount(skippedDays)}</span>}
            </p>
            <ul className={styles.list}>
              {groups.map(group => (
                <li key={group.employeeId} className={styles.row}>
                  <span className={styles.name}>{group.employeeName}</span>
                  {group.attached.length > 0 && (
                    <span className={styles.dates}>{formatDayRanges(group.attached)}</span>
                  )}
                  {group.skipped.length > 0 && (
                    <span className={styles.skipped} title="Нет корректировки — файл не прикладывается">
                      пропуск: {formatDayRanges(group.skipped)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      />
    </RegistryFormModal>
  );
};
