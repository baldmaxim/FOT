/**
 * «Вернуть» удалённый документ (миграция 419): один контракт на пять маршрутов POST …/:id/restore — разовая доплата,
 * разовое удержание (кадры и «Зарплата»), плановое удержание (кадры и «Зарплата»). Право — как у DELETE той же
 * таблицы; месяц не проверяется. Правила возврата — в payroll-document-restore.service.ts.
 *
 * Тело: { expected_deleted_at, confirm_duplicate_ids? } — deleted_at строки из реестра и, у разовых, набор id дублей
 * из ответа 409 (повтор после «Вернуть всё равно?»). Ответы:
 * - 200 { status: 'restored', data } — вернули; 200 { status: 'already_active', data } — уже действует, без записи;
 * - 409 DOCUMENT_RESTORE_STALE — документ удалили снова (или вернули и удалили) в другом окне;
 * - 409 DOCUMENT_RESTORE_DUPLICATE { duplicates } — есть такой же действующий, повтор — с этим набором;
 * - плановое: 409 PLANNED_DEDUCTION_EXISTS — пересечение, как у правки.
 * Здесь — только контракт (схемы и ответ): файл импортирует контроллер разовой доплаты, поэтому без зависимостей от
 * ввода удержаний (иначе цикл модулей). Обработчик разового удержания — staff-deduction-restore.handler.ts.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { DocumentRestoreResult } from '../services/payroll/payroll-document-restore.service.js';

export const DOCUMENT_RESTORE_STALE_CODE = 'DOCUMENT_RESTORE_STALE';
export const DOCUMENT_RESTORE_DUPLICATE_CODE = 'DOCUMENT_RESTORE_DUPLICATE';

/** deleted_at строки реестра: ISO UTC с микросекундами — сравнивается текстом, без разбора в Date. */
const expectedDeletedAtSchema = z.string({ required_error: 'Обновите таблицу', invalid_type_error: 'Обновите таблицу' })
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/, 'Обновите таблицу');

/** Разовая доплата и разовое удержание: подтверждение дублей — набор id из ответа 409. */
export const documentRestoreSchema = z.object({
  expected_deleted_at: expectedDeletedAtSchema,
  confirm_duplicate_ids: z.array(z.number().int().positive()).max(500).optional(),
}).strict();

/** Плановое удержание: подтверждения нет — пересечение не возвращается. */
export const plannedRestoreSchema = z.object({ expected_deleted_at: expectedDeletedAtSchema }).strict();

export const DOCUMENT_RESTORE_STALE_BODY = {
  success: false as const,
  error: 'Документ изменили в другом окне — обновите таблицу',
  code: DOCUMENT_RESTORE_STALE_CODE,
};

/** Ответ на итог возврата (без отказов, которые у вида свои). */
export const sendDocumentRestoreResult = <T>(
  res: Response,
  result: DocumentRestoreResult<T>,
  duplicateError = 'Уже есть такой же действующий документ',
): void => {
  if (result.status === 'stale') {
    res.status(409).json(DOCUMENT_RESTORE_STALE_BODY);
  } else if (result.status === 'duplicate') {
    res.status(409).json({
      success: false, error: duplicateError, code: DOCUMENT_RESTORE_DUPLICATE_CODE, duplicates: result.duplicates,
    });
  } else {
    res.json({ success: true, status: result.status, data: result.row });
  }
};
