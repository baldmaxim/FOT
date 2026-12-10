/**
 * Добавление и правка разового удержания — общие у кадров (staff-deductions.controller.ts) и «Зарплаты»
 * (payroll-staff-deductions.controller.ts); различаются правом на сотрудника и пометкой source в аудите.
 *
 * С миграции 403 — комментарий и файлы: тело — JSON или multipart (data + files), снятие — remove_file_ids. Файлы
 * грузятся в R2 до транзакции; удержание, строки файлов и аудит — одной транзакцией; не сохранено — загруженное
 * удаляется, снятые объекты (на которые больше никто не ссылается) — после коммита.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { deleteSupplementObjects } from '../services/payroll/payroll-supplement-files.js';
import { addDeduction, getDeduction, updateDeduction } from '../services/staff-deductions.service.js';
import { handlePayrollZodError, parsePayrollDictionaryId } from './payroll-dictionary.helpers.js';
import {
  deductionFilesAudit,
  handleUploadError,
  readDeductionBody,
  uploadDeductionRequestFiles,
  withUploadedDeductionFiles,
  type IDeductionFilesRequest,
} from './payroll-deduction-files.handlers.js';
import {
  sendStaffDeductionWriteRefusal,
  staffDeductionAddRefusal,
  staffDeductionAddSchema,
  staffDeductionAuditDetails,
  staffDeductionUpdateRefusal,
  staffDeductionUpdateSchema,
} from './staff-deduction-input.js';

const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const NOT_FOUND = { success: false, error: 'Удержание не найдено' };

interface IStaffDeductionWriteConfig {
  /** Можно ли записывать удержание сотрудника (кадры — охват или «Уволенные», «Зарплата» — штат зарплаты). */
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  /** Пометка раздела в аудите («Зарплата» — deduction_registry); кадры — без неё. */
  auditSource?: string;
  logPrefix: string;
  addError: string;
  updateError: string;
}

export const createStaffDeductionWriteHandlers = (config: IStaffDeductionWriteConfig) => {
  const source = config.auditSource ? { source: config.auditSource } : {};

  /**
   * POST { employee_id, kind_id, subkind_id?, month, amount, место и дата?, comment? } или multipart (data + files до
   * 10) — добавить удержание.
   */
  const add = async (req: IDeductionFilesRequest, res: Response): Promise<void> => {
    try {
      const body = readDeductionBody(req, res);
      if (body === null) return;
      const { employee_id: employeeId, ...input } = staffDeductionAddSchema.parse(body);
      const refusal = await staffDeductionAddRefusal(employeeId, input.month);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      if (!(await config.canWrite(req, employeeId))) {
        res.status(403).json(NO_ACCESS);
        return;
      }
      const uploaded = await uploadDeductionRequestFiles(req, res);
      if (!uploaded) return;
      const deduction = await withUploadedDeductionFiles(
        uploaded,
        () => addDeduction(employeeId, input, {
          files: uploaded,
          audit: (client, created) => auditService.logFromRequestWithClient(
            client, req, req.user.id, 'STAFF_DEDUCTION_ADDED', {
              entityType: 'staff_deductions',
              entityId: String(created.id),
              details: {
                ...source,
                ...staffDeductionAuditDetails(created),
                ...(created.files.length > 0 ? { files: deductionFilesAudit(created.files) } : {}),
              },
            },
          ),
        }),
        result => typeof result !== 'string',
      );
      if (typeof deduction === 'string') {
        sendStaffDeductionWriteRefusal(res, deduction);
        return;
      }
      res.json({ success: true, data: deduction });
    } catch (err) {
      if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
      console.error(`${config.logPrefix}.add error:`, err);
      res.status(500).json({ success: false, error: config.addError });
    }
  };

  /**
   * PATCH /:id { kind_id, subkind_id?, month, amount, место и дата?, comment?, remove_file_ids? } или multipart —
   * сотрудник не меняется; comment не прислан — прежний, remove_file_ids — ничего не снимается.
   */
  const update = async (req: IDeductionFilesRequest, res: Response): Promise<void> => {
    try {
      const id = parsePayrollDictionaryId(req);
      if (id === null) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      const body = readDeductionBody(req, res);
      if (body === null) return;
      const { remove_file_ids: removeFileIds, ...input } = staffDeductionUpdateSchema.parse(body);
      const current = await getDeduction(id);
      if (!current) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      if (!(await config.canWrite(req, current.employee_id))) {
        res.status(403).json(NO_ACCESS);
        return;
      }
      if (current.deleted_at) {
        sendStaffDeductionWriteRefusal(res, 'deleted');
        return;
      }
      const refusal = await staffDeductionUpdateRefusal(current.employee_id, input.month, current.month);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      const uploaded = await uploadDeductionRequestFiles(req, res, current.files.length - removeFileIds.length);
      if (!uploaded) return;
      const updated = await withUploadedDeductionFiles(
        uploaded,
        () => updateDeduction(id, input, {
          addFiles: uploaded,
          removeFileIds,
          audit: (client, before, after, files) => auditService.logFromRequestWithClient(
            client, req, req.user.id, 'STAFF_DEDUCTION_UPDATED', {
              entityType: 'staff_deductions',
              entityId: String(id),
              details: {
                ...source,
                from: staffDeductionAuditDetails(before),
                to: staffDeductionAuditDetails(after),
                ...(files.added.length > 0 ? { files_added: deductionFilesAudit(files.added) } : {}),
                ...(files.removed.length > 0 ? { files_removed: deductionFilesAudit(files.removed) } : {}),
              },
            },
          ),
        }),
        result => result !== null && typeof result !== 'string',
      );
      if (updated === null) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      if (typeof updated === 'string') {
        sendStaffDeductionWriteRefusal(res, updated);
        return;
      }
      await deleteSupplementObjects(updated.removedKeys);
      res.json({ success: true, data: updated.after });
    } catch (err) {
      if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
      console.error(`${config.logPrefix}.update error:`, err);
      res.status(500).json({ success: false, error: config.updateError });
    }
  };

  return { add, update };
};
