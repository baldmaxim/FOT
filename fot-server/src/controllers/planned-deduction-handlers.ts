/**
 * Обработчики плановых удержаний (миграция 357) — одни для кадров и «Зарплаты»; разделы отличаются охватом
 * списков, правом на сотрудника и признаком правки строки (IPlannedDeductionAccess). Правила записи — в сервисе
 * (payroll-planned-deductions.service.ts): пересечение, updated_at, «Убрать», история.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import {
  addPlannedDeduction,
  getPlannedDeduction,
  listPlannedDeductionMonths,
  listPlannedDeductions,
  removePlannedDeduction,
  updatePlannedDeduction,
  type IPlannedDeduction,
  type PlannedDeductionConflict,
  type PlannedDeductionScope,
} from '../services/payroll/payroll-planned-deductions.service.js';
import { isPayrollStaffEmployee } from '../services/payroll/payroll-registry-scope.service.js';
import { deleteSupplementObjects } from '../services/payroll/payroll-supplement-files.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { handlePayrollZodError, parsePayrollDictionaryId } from './payroll-dictionary.helpers.js';
import {
  deductionFilesAudit,
  deductionFileUrlHandler,
  handleUploadError,
  readDeductionBody,
  uploadDeductionRequestFiles,
  withUploadedDeductionFiles,
  type IDeductionFilesRequest,
} from './payroll-deduction-files.handlers.js';
import { restorePlannedDeduction } from '../services/payroll/payroll-document-restore.service.js';
import { documentDeletedBody, includeDeletedQuery, resolveDeleter } from './payroll-document-deletion.js';
import { plannedRestoreSchema, sendDocumentRestoreResult } from './payroll-document-restore.js';
import {
  PLANNED_DEDUCTION_NOT_FOUND,
  PLANNED_DEDUCTION_STALE,
  plannedByMonthStarts,
  plannedDeductionAddSchema,
  plannedDeductionAuditDetails,
  plannedDeductionExistsBody,
  plannedDeductionRemoveSchema,
  plannedDeductionUpdateSchema,
  plannedListMonthStarts,
} from './planned-deduction-input.js';
import {
  STAFF_DEDUCTION_REF_MISSING,
  STAFF_DEDUCTION_WRITE_REFUSALS,
  staffDeductionAddRefusal,
  staffDeductionUpdateRefusal,
} from './staff-deduction-input.js';

/** Что у раздела своё: охват, права, признак правки строки и подпись источника в аудите. */
export interface IPlannedDeductionAccess {
  /** 'staff' — кадры, 'deduction_registry' — «Зарплата». */
  source: string;
  scope: (req: AuthenticatedRequest) => Promise<PlannedDeductionScope>;
  /** Можно ли менять строки сотрудника (добавить, ✎, 🗑). */
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  /** Признак правки строки списка; один раз на запрос. */
  editPredicate: (req: AuthenticatedRequest) => Promise<(employeeId: number) => boolean>;
}

const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const PLANNED_DEDUCTION_DELETED = documentDeletedBody('Плановое удержание уже удалено — обновите таблицу');

const currentMonth = (): string => moscowTodayIso().slice(0, 7);

/** 409/400 на отказ записи планового: пересечение, изменили, удалено, файлы (403). */
const sendPlannedConflict = (res: Response, result: PlannedDeductionConflict): void => {
  if (result.conflict === 'exists') {
    res.status(409).json(plannedDeductionExistsBody(result.existing));
  } else if (result.conflict === 'deleted') {
    res.status(409).json(PLANNED_DEDUCTION_DELETED);
  } else if (result.conflict === 'files_stale' || result.conflict === 'files_limit') {
    const answer = STAFF_DEDUCTION_WRITE_REFUSALS[result.conflict];
    res.status(answer.status).json(answer.body);
  } else {
    res.status(409).json(PLANNED_DEDUCTION_STALE);
  }
};

/** Сохранено ли (не отказ): иначе загруженные файлы удаляются. */
const plannedSaved = (result: object | string | null): boolean => (
  result !== null && typeof result !== 'string' && !('conflict' in result)
);

const withRowCanEdit = <Row extends { employee_id: number }>(rows: Row[], canEdit: (employeeId: number) => boolean) =>
  rows.map(row => ({ ...row, can_edit: canEdit(row.employee_id) }));

export const createPlannedDeductionHandlers = (access: IPlannedDeductionAccess) => {
  /** Строка по :id, которую можно править; иначе ответ отправлен и null. */
  const writable = async (req: AuthenticatedRequest, res: Response): Promise<{ id: number; current: IPlannedDeduction } | null> => {
    const id = parsePayrollDictionaryId(req);
    const current = id === null ? null : await getPlannedDeduction(id);
    if (id === null || !current) {
      res.status(404).json(PLANNED_DEDUCTION_NOT_FOUND);
      return null;
    }
    if (!(await access.canWrite(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return null;
    }
    return { id, current };
  };

  /** GET …?months=[&include_deleted=1] — периоды, задевающие месяцы (без параметра — текущий, all — все). */
  const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const months = plannedListMonthStarts(req.query.months, currentMonth());
      const [scope, canEdit] = await Promise.all([access.scope(req), access.editPredicate(req)]);
      const rows = await listPlannedDeductions(scope, months, { includeDeleted: includeDeletedQuery(req) });
      res.json({ success: true, data: withRowCanEdit(rows, canEdit) });
    } catch (err) {
      if (handlePayrollZodError(err, res)) return;
      console.error('plannedDeductions.list error:', err);
      res.status(500).json({ success: false, error: 'Ошибка получения плановых удержаний' });
    }
  };

  /** GET …/by-month?months=[&include_deleted=1] — плановые по месяцам, как в расчёте (all — 400). */
  const listByMonth = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const months = plannedByMonthStarts(req.query.months, currentMonth());
      const [scope, canEdit] = await Promise.all([access.scope(req), access.editPredicate(req)]);
      const rows = await listPlannedDeductionMonths(scope, months, { includeDeleted: includeDeletedQuery(req) });
      res.json({ success: true, data: withRowCanEdit(rows, canEdit) });
    } catch (err) {
      if (handlePayrollZodError(err, res)) return;
      console.error('plannedDeductions.listByMonth error:', err);
      res.status(500).json({ success: false, error: 'Ошибка получения плановых удержаний' });
    }
  };

  /**
   * POST { employee_id, kind_id, subkind_id?, amount, month_from, month_to?, last_month_amount?, comment? } или
   * multipart (data + files до 10) — назначить плановое. Удержание, файлы, история и аудит — одной транзакцией.
   */
  const add = async (req: IDeductionFilesRequest, res: Response): Promise<void> => {
    try {
      const body = readDeductionBody(req, res);
      if (body === null) return;
      const { employee_id: employeeId, ...input } = plannedDeductionAddSchema.parse(body);
      // Как разовое: работающему или уволенному с началом не позже месяца увольнения, не подрядчику, не из архива.
      const refusal = await staffDeductionAddRefusal(employeeId, input.month_from);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      if (!(await access.canWrite(req, employeeId))) {
        res.status(403).json(NO_ACCESS);
        return;
      }
      const uploaded = await uploadDeductionRequestFiles(req, res);
      if (!uploaded) return;
      const result = await withUploadedDeductionFiles(
        uploaded,
        () => addPlannedDeduction(employeeId, input, req.user.id, {
          files: uploaded,
          audit: (client, created) => auditService.logFromRequestWithClient(
            client, req, req.user.id, 'PAYROLL_PLANNED_DEDUCTION_ADDED', {
              entityType: 'payroll_planned_deductions',
              entityId: String(created.id),
              details: {
                source: access.source,
                ...plannedDeductionAuditDetails(created),
                ...(created.files.length > 0 ? { files: deductionFilesAudit(created.files) } : {}),
              },
            },
          ),
        }),
        plannedSaved,
      );
      if (typeof result === 'string') {
        res.status(409).json(STAFF_DEDUCTION_REF_MISSING[result]);
        return;
      }
      if ('conflict' in result) {
        sendPlannedConflict(res, result);
        return;
      }
      res.json({ success: true, data: result });
    } catch (err) {
      if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
      console.error('plannedDeductions.add error:', err);
      res.status(500).json({ success: false, error: 'Ошибка добавления планового удержания' });
    }
  };

  /**
   * PATCH /:id { kind_id, subkind_id?, amount, month_from, month_to?, last_month_amount?, comment?, remove_file_ids?,
   * expected_updated_at } или multipart — сотрудник не меняется; comment не прислан — прежний.
   */
  const update = async (req: IDeductionFilesRequest, res: Response): Promise<void> => {
    try {
      const body = readDeductionBody(req, res);
      if (body === null) return;
      const {
        expected_updated_at: expected, remove_file_ids: removeFileIds, ...input
      } = plannedDeductionUpdateSchema.parse(body);
      const target = await writable(req, res);
      if (!target) return;
      if (target.current.deleted_at) {
        res.status(409).json(PLANNED_DEDUCTION_DELETED);
        return;
      }
      const refusal = await staffDeductionUpdateRefusal(target.current.employee_id, input.month_from, target.current.month_from);
      if (refusal) {
        res.status(refusal.status).json(refusal.body);
        return;
      }
      const uploaded = await uploadDeductionRequestFiles(req, res, target.current.files.length - removeFileIds.length);
      if (!uploaded) return;
      const result = await withUploadedDeductionFiles(
        uploaded,
        () => updatePlannedDeduction(target.id, input, expected, req.user.id, {
          addFiles: uploaded,
          removeFileIds,
          audit: (client, before, after, files) => auditService.logFromRequestWithClient(
            client, req, req.user.id, 'PAYROLL_PLANNED_DEDUCTION_UPDATED', {
              entityType: 'payroll_planned_deductions',
              entityId: String(target.id),
              details: {
                source: access.source,
                from: plannedDeductionAuditDetails(before),
                to: plannedDeductionAuditDetails(after),
                ...(files.added.length > 0 ? { files_added: deductionFilesAudit(files.added) } : {}),
                ...(files.removed.length > 0 ? { files_removed: deductionFilesAudit(files.removed) } : {}),
              },
            },
          ),
        }),
        plannedSaved,
      );
      if (result === null) {
        res.status(404).json(PLANNED_DEDUCTION_NOT_FOUND);
        return;
      }
      if (typeof result === 'string') {
        res.status(409).json(STAFF_DEDUCTION_REF_MISSING[result]);
        return;
      }
      if ('conflict' in result) {
        sendPlannedConflict(res, result);
        return;
      }
      await deleteSupplementObjects(result.removedKeys);
      res.json({ success: true, data: result.after });
    } catch (err) {
      if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
      console.error('plannedDeductions.update error:', err);
      res.status(500).json({ success: false, error: 'Ошибка сохранения планового удержания' });
    }
  };

  /**
   * Виден ли плановый сотрудника в списке раздела (кадры — список кадров, «Зарплата» — штат зарплаты), правка не
   * нужна: ссылка на файл и файлы исходного при «Копировать».
   */
  const canSee = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => {
    const scope = await access.scope(req);
    if (scope.kind === 'employees') return scope.employeeIds === null || scope.employeeIds.includes(employeeId);
    return isPayrollStaffEmployee(employeeId, scope);
  };

  /** GET …/:id/files/:fileId/url — ссылка на файл планового удержания (403), по праву видеть его. */
  const fileUrl = deductionFileUrlHandler('planned', canSee);

  /**
   * DELETE /:id { expected_updated_at } — «Убрать»: идущее закрывается месяцем перед текущим (прошлые месяцы
   * остаются), не начавшееся или кончившееся — удаляется пометкой (миграция 402). Ответ: { action: 'closed' |
   * 'removed', data }; повтор по удалённому — 'removed' с прежней строкой, без записи; повтор закрытия — 409 STALE.
   * Аудит — в той же транзакции.
   */
  const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const { expected_updated_at: expected } = plannedDeductionRemoveSchema.parse(req.body ?? {});
      const target = await writable(req, res);
      if (!target) return;
      const result = await removePlannedDeduction(target.id, expected, currentMonth(), await resolveDeleter(req),
        (client, written) => auditService.logFromRequestWithClient(client, req, req.user.id,
          written.action === 'closed' ? 'PAYROLL_PLANNED_DEDUCTION_CLOSED' : 'PAYROLL_PLANNED_DEDUCTION_REMOVED', {
            entityType: 'payroll_planned_deductions',
            entityId: String(target.id),
            details: written.action === 'closed'
              ? {
                source: access.source,
                from: plannedDeductionAuditDetails(written.before),
                to: plannedDeductionAuditDetails(written.after),
              }
              : { source: access.source, ...plannedDeductionAuditDetails(written.before) },
          }));
      if (result === null) {
        res.status(404).json(PLANNED_DEDUCTION_NOT_FOUND);
        return;
      }
      if ('conflict' in result) {
        res.status(409).json(PLANNED_DEDUCTION_STALE);
        return;
      }
      if (result.action === 'closed') {
        res.json({ success: true, action: 'closed', data: result.after });
        return;
      }
      res.json({ success: true, action: 'removed', data: result.action === 'removed' ? result.after : result.before });
    } catch (err) {
      if (handlePayrollZodError(err, res)) return;
      console.error('plannedDeductions.remove error:', err);
      res.status(500).json({ success: false, error: 'Ошибка удаления планового удержания' });
    }
  };

  /**
   * POST …/:id/restore — вернуть удалённое плановое целиком (миграция 419): право — как у «Убрать»; пересечение с
   * действующим того же вида и подвида — 409 как у правки.
   */
  const restore = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
      const { expected_deleted_at: expected } = plannedRestoreSchema.parse(req.body ?? {});
      const target = await writable(req, res);
      if (!target) return;
      const result = await restorePlannedDeduction(target.id, req.user.id, {
        expectedDeletedAt: expected,
        audit: (client, row) => auditService.logFromRequestWithClient(client, req, req.user.id,
          'PAYROLL_PLANNED_DEDUCTION_RESTORED', {
            entityType: 'payroll_planned_deductions',
            entityId: String(target.id),
            details: { source: access.source, ...plannedDeductionAuditDetails(row) },
          }),
      });
      if (result === null) {
        res.status(404).json(PLANNED_DEDUCTION_NOT_FOUND);
        return;
      }
      if (result.status === 'exists') {
        res.status(409).json(plannedDeductionExistsBody(result.existing));
        return;
      }
      sendDocumentRestoreResult(res, result);
    } catch (err) {
      if (handlePayrollZodError(err, res)) return;
      console.error('plannedDeductions.restore error:', err);
      res.status(500).json({ success: false, error: 'Ошибка возврата планового удержания' });
    }
  };

  return { list, listByMonth, add, update, remove, restore, fileUrl, canSee };
};
