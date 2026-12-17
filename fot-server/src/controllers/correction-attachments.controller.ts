import type { Response } from 'express';
import {
  canWriteEmployeeInScope,
} from '../services/data-scope.service.js';
import { r2Service } from '../services/r2.service.js';
import { sanitizeFileName } from '../utils/file-validation.utils.js';
import { decodeMulterFilename } from '../utils/multer-filename.utils.js';
import { isCorrectionFileMimeAllowed } from '../utils/correction-file-mime.js';
import type { AuthenticatedRequest } from '../types/index.js';
import {
  createCorrectionAttachment,
  createCorrectionAttachmentForMany,
  listCorrectionAttachments,
  loadAdjustmentsByIds,
  loadCorrectionAdjustmentById,
} from '../services/correction-attachments.service.js';
import {
  CorrectionFileError,
  isDocumentLinkedToAdjustment,
  loadCorrectionDocumentDays,
  removeCorrectionDocument,
} from '../services/correction-attachments-days.service.js';
import { auditService, AUDIT_ACTIONS } from '../services/audit.service.js';
import { loadCorrectionSourceRequest } from '../services/correction-source-request.service.js';

interface MulterRequest extends AuthenticatedRequest {
  file?: Express.Multer.File;
}

const isMimeAllowed = isCorrectionFileMimeAllowed;

const parseAdjustmentId = (raw: string): number | null => {
  const id = Number(raw);
  return Number.isFinite(id) && id > 0 ? id : null;
};

const MAX_BULK_ADJUSTMENTS = 100;

/** Парсит adjustment_ids из multipart-поля: JSON-массив или CSV. Возвращает уникальные id. */
const parseAdjustmentIds = (raw: unknown): number[] | null => {
  if (raw == null) return null;
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      arr = JSON.parse(trimmed);
    } catch {
      arr = trimmed.split(',');
    }
  }
  if (!Array.isArray(arr)) return null;
  const ids: number[] = [];
  for (const item of arr) {
    const id = Number(item);
    if (!Number.isInteger(id) || id <= 0) return null;
    ids.push(id);
  }
  return [...new Set(ids)];
};

const ensureAdjustmentAccess = async (
  req: AuthenticatedRequest,
  res: Response,
  adjustmentId: number,
) => {
  const adj = await loadCorrectionAdjustmentById(adjustmentId);
  if (!adj) {
    res.status(404).json({ success: false, error: 'Корректировка не найдена' });
    return null;
  }
  if (!(await canWriteEmployeeInScope(req, adj.employee_id))) {
    res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
    return null;
  }
  return adj;
};

const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const adjustmentId = parseAdjustmentId(req.params.id);
    if (adjustmentId == null) {
      res.status(400).json({ success: false, error: 'Некорректный id корректировки' });
      return;
    }
    const adj = await ensureAdjustmentAccess(req, res, adjustmentId);
    if (!adj) return;

    if (!(await r2Service.isEnabledAsync())) {
      res.json({ success: true, data: [] });
      return;
    }

    const items = await listCorrectionAttachments(adj);
    const data = await Promise.all(items.map(async (item) => ({
      id: item.id,
      source: item.source,
      original_name: item.original_name,
      mime_type: item.mime_type,
      file_size: item.file_size,
      uploaded_at: item.uploaded_at,
      uploader_name: item.uploader_name,
      download_url: await r2Service.generateDownloadUrl(item.r2_key, item.original_name),
      preview_url: await r2Service.generateDownloadUrl(item.r2_key, item.original_name, 'inline'),
    })));
    res.json({ success: true, data });
  } catch (err) {
    console.error('correction-attachments.list error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения файлов корректировки' });
  }
};

const upload = async (req: MulterRequest, res: Response): Promise<void> => {
  try {
    if (!(await r2Service.isEnabledAsync())) {
      res.status(503).json({ success: false, error: 'R2 хранилище не настроено' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Файл обязателен' });
      return;
    }

    const adjustmentId = parseAdjustmentId(req.params.id);
    if (adjustmentId == null) {
      res.status(400).json({ success: false, error: 'Некорректный id корректировки' });
      return;
    }
    const adj = await ensureAdjustmentAccess(req, res, adjustmentId);
    if (!adj) return;

    const file = req.file;
    const mimeType = file.mimetype || 'application/octet-stream';
    if (!isMimeAllowed(mimeType)) {
      res.status(400).json({ success: false, error: 'Тип файла не разрешён' });
      return;
    }
    if (file.size <= 0) {
      res.status(400).json({ success: false, error: 'Пустой файл' });
      return;
    }

    const safeFileName = sanitizeFileName(decodeMulterFilename(file.originalname));

    const r2Key = r2Service.generateKey(adj.employee_id, safeFileName);
    await r2Service.uploadObject(r2Key, file.buffer, mimeType);

    let attachment;
    try {
      attachment = await createCorrectionAttachment({
        adjustmentId,
        employeeId: adj.employee_id,
        fileName: safeFileName,
        fileSize: file.size,
        mimeType,
        r2Key,
        uploadedBy: req.user.id,
      });
    } catch (insertErr) {
      try { await r2Service.deleteObject(r2Key); } catch { /* best-effort */ }
      throw insertErr;
    }

    const downloadUrl = await r2Service.generateDownloadUrl(attachment.r2_key, attachment.original_name);
    const previewUrl = await r2Service.generateDownloadUrl(attachment.r2_key, attachment.original_name, 'inline');
    res.json({
      success: true,
      data: {
        id: attachment.id,
        source: attachment.source,
        original_name: attachment.original_name,
        mime_type: attachment.mime_type,
        file_size: attachment.file_size,
        uploaded_at: attachment.uploaded_at,
        uploader_name: attachment.uploader_name,
        download_url: downloadUrl,
        preview_url: previewUrl,
      },
    });
  } catch (err) {
    console.error('correction-attachments.upload error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки файла' });
  }
};

const uploadBulk = async (req: MulterRequest, res: Response): Promise<void> => {
  try {
    if (!(await r2Service.isEnabledAsync())) {
      res.status(503).json({ success: false, error: 'R2 хранилище не настроено' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Файл обязателен' });
      return;
    }

    const adjustmentIds = parseAdjustmentIds((req.body as Record<string, unknown> | undefined)?.adjustment_ids);
    if (!adjustmentIds || adjustmentIds.length === 0) {
      res.status(400).json({ success: false, error: 'Не переданы корректировки' });
      return;
    }
    if (adjustmentIds.length > MAX_BULK_ADJUSTMENTS) {
      res.status(400).json({ success: false, error: `Слишком много корректировок (макс. ${MAX_BULK_ADJUSTMENTS})` });
      return;
    }

    const adjustments = await loadAdjustmentsByIds(adjustmentIds);
    if (adjustments.length !== adjustmentIds.length) {
      res.status(400).json({ success: false, error: 'Часть корректировок не найдена' });
      return;
    }
    const employeeIds = [...new Set(adjustments.map(adj => adj.employee_id))];
    if (employeeIds.length !== 1) {
      res.status(400).json({ success: false, error: 'Все корректировки должны быть одного сотрудника' });
      return;
    }
    const employeeId = employeeIds[0];
    if (!(await canWriteEmployeeInScope(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }

    const file = req.file;
    const mimeType = file.mimetype || 'application/octet-stream';
    if (!isMimeAllowed(mimeType)) {
      res.status(400).json({ success: false, error: 'Тип файла не разрешён' });
      return;
    }
    if (file.size <= 0) {
      res.status(400).json({ success: false, error: 'Пустой файл' });
      return;
    }

    const safeFileName = sanitizeFileName(decodeMulterFilename(file.originalname));
    const r2Key = r2Service.generateKey(employeeId, safeFileName);
    await r2Service.uploadObject(r2Key, file.buffer, mimeType);

    let attachment;
    try {
      attachment = await createCorrectionAttachmentForMany({
        adjustmentIds,
        employeeId,
        fileName: safeFileName,
        fileSize: file.size,
        mimeType,
        r2Key,
        uploadedBy: req.user.id,
      });
    } catch (insertErr) {
      try { await r2Service.deleteObject(r2Key); } catch { /* best-effort */ }
      throw insertErr;
    }

    const downloadUrl = await r2Service.generateDownloadUrl(attachment.r2_key, attachment.original_name);
    const previewUrl = await r2Service.generateDownloadUrl(attachment.r2_key, attachment.original_name, 'inline');
    res.json({
      success: true,
      data: {
        id: attachment.id,
        source: attachment.source,
        original_name: attachment.original_name,
        mime_type: attachment.mime_type,
        file_size: attachment.file_size,
        uploaded_at: attachment.uploaded_at,
        uploader_name: attachment.uploader_name,
        download_url: downloadUrl,
        preview_url: previewUrl,
      },
    });
  } catch (err) {
    console.error('correction-attachments.uploadBulk error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки файла' });
  }
};

/**
 * Удаление файла корректировки через конкретную корректировку — «Согласования → Табели» (проверяющий
 * убирает файл у поданного табеля, поэтому закрытый период здесь не проверяется — как и раньше).
 * Файл снимается со ВСЕХ дней: нужен доступ ко всем их сотрудникам.
 */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const adjustmentId = parseAdjustmentId(req.params.id);
    const documentId = parseAdjustmentId(req.params.attId);
    if (adjustmentId == null || documentId == null) {
      res.status(400).json({ success: false, error: 'Некорректные id' });
      return;
    }
    const adj = await ensureAdjustmentAccess(req, res, adjustmentId);
    if (!adj) return;
    if (!(await isDocumentLinkedToAdjustment(documentId, adjustmentId))) {
      res.status(409).json({
        success: false,
        error: 'Файл прикреплён к исходной заявке — удалите его в карточке заявления',
      });
      return;
    }

    const days = (await loadCorrectionDocumentDays([documentId])).get(documentId) ?? [];
    for (const employeeId of new Set(days.map(day => day.employeeId))) {
      if (!(await canWriteEmployeeInScope(req, employeeId))) {
        res.status(403).json({ success: false, error: 'Нет доступа к части связанных дней' });
        return;
      }
    }

    let removed;
    try {
      removed = await removeCorrectionDocument({ documentId, expectedDays: null, checkClosed: false });
    } catch (err) {
      if (err instanceof CorrectionFileError) {
        res.status(err.code === 'not_found' ? 404 : 409).json({ success: false, error: err.message });
        return;
      }
      throw err;
    }

    try {
      await r2Service.deleteObject(removed.r2Key);
    } catch (cleanupErr) {
      console.warn('correction-attachments.remove: r2 delete failed', cleanupErr);
    }
    await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.TIMESHEET_CORRECTION_FILE_DELETED, {
      entityType: 'document',
      entityId: String(documentId),
      details: { file_name: removed.fileName, days: removed.days.length, via_adjustment_id: adjustmentId },
    });

    res.json({ success: true });
  } catch (err) {
    console.error('correction-attachments.remove error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления файла' });
  }
};

/** Согласованное заявление, из которого получена корректировка (или null). */
const sourceRequest = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const adjustmentId = parseAdjustmentId(req.params.id);
    if (adjustmentId == null) {
      res.status(400).json({ success: false, error: 'Некорректный id корректировки' });
      return;
    }
    const adj = await ensureAdjustmentAccess(req, res, adjustmentId);
    if (!adj) return;

    res.json({ success: true, data: await loadCorrectionSourceRequest(adj.id) });
  } catch (err) {
    console.error('correction-attachments.sourceRequest error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения заявления корректировки' });
  }
};

export const correctionAttachmentsController = {
  list,
  upload,
  uploadBulk,
  remove,
  sourceRequest,
};
