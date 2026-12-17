import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../types/index.js';
import { r2Service } from '../services/r2.service.js';
import { auditService, AUDIT_ACTIONS } from '../services/audit.service.js';
import { assertBulkAllowed, CorrectionRestrictionError } from '../services/correction-restrictions.service.js';
import {
  attachCorrectionFile,
  CorrectionFileError,
  listDayCorrectionAttachments,
  loadAdjustmentDaysByIds,
  loadCorrectionDocumentDays,
  loadForeignCorrectionDocumentIds,
  removeCorrectionDocument,
  type ICorrectionDay,
} from '../services/correction-attachments-days.service.js';
import type { ICorrectionAttachment } from '../services/correction-attachments.service.js';
import { failClosedPeriod } from '../utils/timesheet-lock-response.js';
import { sanitizeFileName } from '../utils/file-validation.utils.js';
import { decodeMulterFilename } from '../utils/multer-filename.utils.js';
import { isCorrectionFileMimeAllowed } from '../utils/correction-file-mime.js';
import { canRemoveFromDays, canViewDay, checkDaysEditable } from './correction-day-guard.js';

interface MulterRequest extends AuthenticatedRequest {
  file?: Express.Multer.File;
}

const MAX_ITEMS = 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const daysSchema = z.array(z.object({
  employee_id: z.number().int().positive(),
  work_date: z.string().regex(ISO_DATE),
})).min(1).max(MAX_ITEMS);
const adjustmentIdsSchema = z.array(z.number().int().positive()).min(1).max(MAX_ITEMS);

/** multipart-поле с JSON; undefined — поле не прислано, null — прислано, но не JSON. */
const parseJsonField = (raw: unknown): unknown => {
  if (raw == null || raw === '') return undefined;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const parsePositiveInt = (raw: unknown): number | null => {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
};

const toDto = async (item: ICorrectionAttachment) => ({
  id: item.id,
  source: item.source,
  original_name: item.original_name,
  mime_type: item.mime_type,
  file_size: item.file_size,
  uploaded_at: item.uploaded_at,
  uploader_name: item.uploader_name,
  download_url: await r2Service.generateDownloadUrl(item.r2_key, item.original_name),
  preview_url: await r2Service.generateDownloadUrl(item.r2_key, item.original_name, 'inline'),
});

/** Отказ сервиса → HTTP. true — ответ отправлен. */
const replyFileError = (req: AuthenticatedRequest, res: Response, err: unknown): boolean => {
  if (!(err instanceof CorrectionFileError)) return false;
  if (err.code === 'period_closed' && err.lock) {
    failClosedPeriod(res, err.lock, req.user);
    return true;
  }
  const status = err.code === 'not_found' ? 404 : 409;
  res.status(status).json({ success: false, error: err.message, code: err.code.toUpperCase() });
  return true;
};

/**
 * POST /api/timesheet/corrections/attachments/days — один файл на корректировки выбранных дней
 * (`days`: [{employee_id, work_date}]) или на точные корректировки (`adjustment_ids`: после
 * «Внести корректировку»). Один объект R2, один документ, ссылки на все корректировки.
 */
const uploadForDays = async (req: MulterRequest, res: Response): Promise<void> => {
  try {
    if (!(await r2Service.isEnabledAsync())) {
      res.status(503).json({ success: false, error: 'R2 хранилище не настроено' });
      return;
    }
    const file = req.file;
    if (!file) {
      res.status(400).json({ success: false, error: 'Файл обязателен' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawDays = parseJsonField(body.days);
    const rawIds = parseJsonField(body.adjustment_ids);
    if ((rawDays === undefined) === (rawIds === undefined)) {
      res.status(400).json({ success: false, error: 'Передайте дни (days) или корректировки (adjustment_ids)' });
      return;
    }

    try {
      await assertBulkAllowed(req.user.system_role_id);
    } catch (err) {
      if (err instanceof CorrectionRestrictionError) {
        res.status(403).json({ success: false, error: err.message, code: err.code });
        return;
      }
      throw err;
    }

    let target: { days: ICorrectionDay[] } | { adjustmentIds: number[] };
    let days: ICorrectionDay[];
    if (rawDays !== undefined) {
      const parsed = daysSchema.safeParse(rawDays);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: 'Некорректный список дней' });
        return;
      }
      days = parsed.data.map(item => ({ employeeId: item.employee_id, workDate: item.work_date }));
      target = { days };
    } else {
      const parsed = adjustmentIdsSchema.safeParse(rawIds);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: 'Некорректный список корректировок' });
        return;
      }
      const adjustmentIds = [...new Set(parsed.data)];
      days = await loadAdjustmentDaysByIds(adjustmentIds);
      if (days.length === 0) {
        res.status(409).json({ success: false, error: 'У выбранных дней нет корректировок', code: 'NO_ADJUSTMENTS' });
        return;
      }
      target = { adjustmentIds };
    }

    const forbidden = await checkDaysEditable(req, days);
    if (forbidden) {
      res.status(403).json({ success: false, error: forbidden });
      return;
    }

    const mimeType = file.mimetype || 'application/octet-stream';
    if (!isCorrectionFileMimeAllowed(mimeType)) {
      res.status(400).json({ success: false, error: 'Тип файла не разрешён' });
      return;
    }
    if (file.size <= 0) {
      res.status(400).json({ success: false, error: 'Пустой файл' });
      return;
    }

    const fileName = sanitizeFileName(decodeMulterFilename(file.originalname));
    const employeeIds = [...new Set(days.map(day => day.employeeId))];
    const r2Key = r2Service.generateKey(employeeIds.length === 1 ? employeeIds[0] : 'shared', fileName);
    await r2Service.uploadObject(r2Key, file.buffer, mimeType);

    let result;
    try {
      result = await attachCorrectionFile({
        target,
        fileName,
        fileSize: file.size,
        mimeType,
        r2Key,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        uploadedBy: req.user.id,
      });
    } catch (err) {
      try { await r2Service.deleteObject(r2Key); } catch { /* best-effort */ }
      if (replyFileError(req, res, err)) return;
      throw err;
    }

    if (result.reused) {
      // Двойной клик: тот же файл уже лежит на этих днях — новый объект R2 не нужен.
      try { await r2Service.deleteObject(r2Key); } catch { /* best-effort */ }
    } else {
      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.TIMESHEET_CORRECTION_FILE_ATTACHED, {
        entityType: 'document',
        entityId: String(result.attachment.id),
        details: {
          file_name: result.attachment.original_name,
          file_size: result.attachment.file_size,
          days: result.attachedDays.length,
          skipped_days: result.skippedDays.length,
          employee_ids: result.employeeIds,
        },
      });
    }

    res.json({
      success: true,
      data: {
        attachment: await toDto(result.attachment),
        reused: result.reused,
        attached_days: result.attachedDays.length,
        skipped_days: result.skippedDays.length,
      },
    });
  } catch (err) {
    console.error('correction-attachments-days.uploadForDays error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки файла' });
  }
};

/**
 * GET /api/timesheet/corrections/day-attachments?employee_id&work_date — файлы всех корректировок дня.
 * can_delete сервер считает по ВСЕМ дням файла; сколько дней и людей — только тому, кто может убрать.
 */
const listDay = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = parsePositiveInt(req.query.employee_id);
    const workDate = typeof req.query.work_date === 'string' ? req.query.work_date : '';
    if (employeeId == null || !ISO_DATE.test(workDate)) {
      res.status(400).json({ success: false, error: 'Некорректные сотрудник или дата' });
      return;
    }
    if (!(await canViewDay(req, { employeeId, workDate }))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    if (!(await r2Service.isEnabledAsync())) {
      res.json({ success: true, data: [] });
      return;
    }

    const items = await listDayCorrectionAttachments(employeeId, workDate);
    const adjustmentIds = items.filter(item => item.source === 'adjustment').map(item => item.id);
    // Вложение заявления, видное и в корректировке, убирается в карточке заявления — 🗑 не показываем.
    const foreignIds = await loadForeignCorrectionDocumentIds(adjustmentIds);
    const daysByDoc = await loadCorrectionDocumentDays(adjustmentIds.filter(id => !foreignIds.has(id)));
    const data = await Promise.all(items.map(async (item) => {
      const days = item.source === 'adjustment' ? daysByDoc.get(item.id) ?? [] : [];
      const canDelete = days.length > 0 && await canRemoveFromDays(req, days);
      return {
        ...(await toDto(item)),
        can_delete: canDelete,
        linked_days: canDelete ? days.length : null,
        linked_employees: canDelete ? new Set(days.map(day => day.employeeId)).size : null,
      };
    }));
    res.json({ success: true, data });
  } catch (err) {
    console.error('correction-attachments-days.listDay error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения файлов дня' });
  }
};

/**
 * DELETE /api/timesheet/corrections/attachments/:documentId?expected_days=N — убрать файл со всех дней.
 * N — число дней из подтверждения: если файл за это время приложили куда-то ещё, ответ 409.
 */
const removeDocument = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const documentId = parsePositiveInt(req.params.documentId);
    const rawExpected = req.query.expected_days;
    const expectedDays = rawExpected == null || rawExpected === '' ? null : Number(rawExpected);
    if (documentId == null || (expectedDays != null && (!Number.isInteger(expectedDays) || expectedDays < 0))) {
      res.status(400).json({ success: false, error: 'Некорректный запрос' });
      return;
    }

    const days = (await loadCorrectionDocumentDays([documentId])).get(documentId) ?? [];
    if (days.length === 0) {
      res.status(404).json({ success: false, error: 'Файл не найден' });
      return;
    }
    const forbidden = await checkDaysEditable(req, days);
    if (forbidden) {
      res.status(403).json({ success: false, error: forbidden });
      return;
    }

    let removed;
    try {
      removed = await removeCorrectionDocument({ documentId, expectedDays, checkClosed: true });
    } catch (err) {
      if (replyFileError(req, res, err)) return;
      throw err;
    }

    try {
      await r2Service.deleteObject(removed.r2Key);
    } catch (cleanupErr) {
      console.warn('correction-attachments-days.removeDocument: r2 delete failed', cleanupErr);
    }
    await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.TIMESHEET_CORRECTION_FILE_DELETED, {
      entityType: 'document',
      entityId: String(documentId),
      details: {
        file_name: removed.fileName,
        days: removed.days.length,
        employee_ids: [...new Set(removed.days.map(day => day.employeeId))],
      },
    });
    res.json({ success: true });
  } catch (err) {
    console.error('correction-attachments-days.removeDocument error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления файла' });
  }
};

export const correctionAttachmentsDaysController = {
  uploadForDays,
  listDay,
  removeDocument,
};
