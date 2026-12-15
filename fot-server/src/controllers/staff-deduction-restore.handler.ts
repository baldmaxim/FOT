/**
 * POST …/staff-deductions/:id/restore — «Вернуть» удалённое разовое удержание (миграция 419), общий для кадров и
 * «Зарплаты». Контракт — payroll-document-restore.ts, правила — payroll-document-restore.service.ts.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { restoreDeduction } from '../services/payroll/payroll-document-restore.service.js';
import { getDeduction } from '../services/staff-deductions.service.js';
import { handlePayrollZodError, parsePayrollDictionaryId } from './payroll-dictionary.helpers.js';
import { documentRestoreSchema, sendDocumentRestoreResult } from './payroll-document-restore.js';
import { staffDeductionAuditDetails } from './staff-deduction-input.js';

const DISTRIBUTION_ROW_RESTORE_BODY = {
  success: false as const,
  error: 'Удержание участка возвращается только целиком — в окне «Питание на участок»',
  code: 'DISTRIBUTION_ROW',
};

const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const DEDUCTION_NOT_FOUND = { success: false, error: 'Удержание не найдено' };

/**
 * POST …/staff-deductions/:id/restore — вернуть удалённое разовое удержание; право — как у его DELETE (canWrite).
 * auditSource — подпись раздела в аудите («Зарплата»); у кадров — без неё, как их DELETE.
 */
export const createStaffDeductionRestoreHandler = (options: {
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  auditSource?: string;
  logPrefix: string;
}) => async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const body = documentRestoreSchema.parse(req.body ?? {});
    const id = parsePayrollDictionaryId(req);
    const current = id === null ? null : await getDeduction(id);
    if (id === null || !current) {
      res.status(404).json(DEDUCTION_NOT_FOUND);
      return;
    }
    if (!(await options.canWrite(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const result = await restoreDeduction(id, {
      expectedDeletedAt: body.expected_deleted_at,
      confirmDuplicateIds: body.confirm_duplicate_ids,
      audit: (client, row) => auditService.logFromRequestWithClient(client, req, req.user.id, 'STAFF_DEDUCTION_RESTORED', {
        entityType: 'staff_deductions',
        entityId: String(id),
        details: {
          ...(options.auditSource ? { source: options.auditSource } : {}),
          ...staffDeductionAuditDetails(row),
          ...(body.confirm_duplicate_ids?.length ? { confirmed_duplicate_ids: body.confirm_duplicate_ids } : {}),
        },
      }),
    });
    if (!result) {
      res.status(404).json(DEDUCTION_NOT_FOUND);
      return;
    }
    if (result === 'distribution_row') {
      res.status(409).json(DISTRIBUTION_ROW_RESTORE_BODY);
      return;
    }
    sendDocumentRestoreResult(res, result, 'Уже есть такое же действующее удержание');
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error(`${options.logPrefix}.restore error:`, err);
    res.status(500).json({ success: false, error: 'Ошибка возврата удержания' });
  }
};
