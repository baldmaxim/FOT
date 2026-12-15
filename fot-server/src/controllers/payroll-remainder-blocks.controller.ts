/**
 * «Блокировка премии» (миграция 420): таблица «Справочника» и кнопка «Заблокировать премию» на «Расчётах». Права — как у
 * «К выплате»: читает журнал ведомостей 1С (canViewPayouts1cJournal), пишет правка ведомостей (canEditPayouts1c) — весь
 * штат «Зарплаты». Период — целыми месяцами: клиент шлёт YYYY-MM, сервер хранит 1-е и последнее число. Изменение и аудит —
 * одной транзакцией. Сервис — services/payroll/payroll-remainder-blocks.service.ts.
 */
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService, type AuditAction } from '../services/audit.service.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import { lastDayOfMonth } from '../services/payroll/payroll-payslip.rules.js';
import {
  addRemainderBlock,
  blockRemainderMonth,
  deleteRemainderBlock,
  getRemainderBlock,
  listRemainderBlocks,
  updateRemainderBlock,
  type IRemainderBlock,
  type IRemainderBlockInput,
} from '../services/payroll/payroll-remainder-blocks.service.js';
import {
  handlePayrollZodError,
  parsePayrollDictionaryId,
  payrollEmployeeIdSchema,
  payrollMonthSchema,
} from './payroll-dictionary.helpers.js';

/** Сотрудников за раз из «Расчётов»: столько, сколько строк на экране отдела. */
const MONTH_MAX_IDS = 2000;
const COMMENT_MAX = 500;

const commentSchema = z.string({ required_error: 'Укажите причину', invalid_type_error: 'Укажите причину' })
  .trim().min(1, 'Укажите причину').max(COMMENT_MAX, `Причина — не длиннее ${COMMENT_MAX} символов`);
const monthFields = {
  month_from: payrollMonthSchema('Укажите месяц «с»'),
  month_to: payrollMonthSchema('Неверный месяц «по»').nullable().optional().transform(value => value ?? null),
  comment: commentSchema,
};
const monthsInOrder = (value: { month_from: string; month_to: string | null }): boolean =>
  value.month_to === null || value.month_to >= value.month_from;
const MONTHS_ORDER = { message: 'Месяц «по» раньше месяца «с»', path: ['month_to'] };

const addSchema = z.object({ employee_id: payrollEmployeeIdSchema, ...monthFields }).strict().refine(monthsInOrder, MONTHS_ORDER);
const updateSchema = z.object(monthFields).strict().refine(monthsInOrder, MONTHS_ORDER);
const monthSchema = z.object({
  month: payrollMonthSchema('Укажите месяц'),
  employee_ids: z.array(payrollEmployeeIdSchema).min(1, 'Не выбраны сотрудники').max(MONTH_MAX_IDS, 'Слишком много сотрудников'),
  comment: commentSchema,
}).strict();

const toInput = (value: { month_from: string; month_to: string | null; comment: string }): IRemainderBlockInput => ({
  date_from: `${value.month_from}-01`,
  date_to: value.month_to === null ? null : lastDayOfMonth(value.month_to),
  comment: value.comment,
});

const FORBIDDEN = { success: false, error: 'Нет доступа к «Блокировке премии»' };
const NOT_FOUND = { success: false, error: 'Запись не найдена' };
const NO_EMPLOYEE = { success: false, error: 'Сотрудник не найден' };
const OVERLAP = {
  success: false,
  error: 'У сотрудника уже есть блокировка премии в эти месяцы',
  code: 'REMAINDER_BLOCK_OVERLAP',
};
const ENTITY_TYPE = 'payroll_remainder_block';

const auditDetails = (row: IRemainderBlock) => ({
  employee_id: row.employee_id,
  full_name: row.full_name,
  date_from: row.date_from,
  date_to: row.date_to,
  comment: row.comment,
});

const writeAudit = (
  client: PoolClient,
  req: AuthenticatedRequest,
  action: AuditAction,
  entityId: string,
  details: Record<string, unknown>,
): Promise<void> => auditService.logFromRequestWithClient(client, req, req.user.id, action, {
  entityType: ENTITY_TYPE,
  entityId,
  details,
});

const fail = (res: Response, err: unknown, label: string, message: string): void => {
  if (handlePayrollZodError(err, res)) return;
  // Только тип ошибки: в сообщениях pg бывают ФИО и причины.
  console.error(`payrollRemainderBlocks.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: message });
};

/** GET /api/payroll/remainder-blocks — все блоки (история). */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    const [rows, canEdit] = await Promise.all([listRemainderBlocks(), canEditPayouts1c(req)]);
    res.json({ success: true, data: rows, can_edit: canEdit });
  } catch (err) {
    fail(res, err, 'list', 'Ошибка получения списка');
  }
};

/** POST /api/payroll/remainder-blocks { employee_id, month_from, month_to?, comment } — повтор — та же строка. */
const add = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    const { employee_id: employeeId, ...fields } = addSchema.parse(req.body);
    const result = await addRemainderBlock(employeeId, toInput(fields), req.user.id, (client, row) => (
      writeAudit(client, req, 'PAYROLL_REMAINDER_BLOCK_ADDED', String(row.id), auditDetails(row))
    ));
    if (result === 'overlap') {
      res.status(409).json(OVERLAP);
      return;
    }
    if (result === 'no_employee') {
      res.status(404).json(NO_EMPLOYEE);
      return;
    }
    res.json({ success: true, data: result.row });
  } catch (err) {
    fail(res, err, 'add', 'Ошибка добавления');
  }
};

/** PATCH /api/payroll/remainder-blocks/:id { month_from, month_to?, comment } — сотрудник не меняется. */
const update = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    const id = parsePayrollDictionaryId(req);
    if (id === null || !(await getRemainderBlock(id))) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    const fields = updateSchema.parse(req.body);
    const updated = await updateRemainderBlock(id, toInput(fields), (client, before, after) => (
      writeAudit(client, req, 'PAYROLL_REMAINDER_BLOCK_UPDATED', String(id), { from: auditDetails(before), to: auditDetails(after) })
    ));
    if (updated === null) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (updated === 'overlap') {
      res.status(409).json(OVERLAP);
      return;
    }
    res.json({ success: true, data: updated.after });
  } catch (err) {
    fail(res, err, 'update', 'Ошибка сохранения');
  }
};

/** DELETE /api/payroll/remainder-blocks/:id — снять блок: 1С снова получит остаток (если «К выплате» действует). */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    const id = parsePayrollDictionaryId(req);
    const deleted = id === null ? null : await deleteRemainderBlock(id, (client, row) => (
      writeAudit(client, req, 'PAYROLL_REMAINDER_BLOCK_DELETED', String(id), auditDetails(row))
    ));
    if (!deleted) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    res.json({ success: true, data: deleted });
  } catch (err) {
    fail(res, err, 'remove', 'Ошибка удаления');
  }
};

/**
 * POST /api/payroll/remainder-blocks/month { month, employee_ids, comment } — «Заблокировать премию» на «Расчётах»: блок
 * на один месяц; уже заблокированные в нём и неизвестные — в skipped.
 */
const blockMonth = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(FORBIDDEN);
      return;
    }
    const body = monthSchema.parse(req.body);
    const result = await blockRemainderMonth(body.month, body.employee_ids, body.comment, req.user.id, (client, blocked) => (
      writeAudit(client, req, 'PAYROLL_REMAINDER_BLOCK_ADDED', body.month, {
        month: body.month, comment: body.comment, employee_ids: blocked,
      })
    ));
    res.json({ success: true, data: result });
  } catch (err) {
    fail(res, err, 'blockMonth', 'Ошибка блокировки');
  }
};

export const payrollRemainderBlocksController = { list, add, update, remove, blockMonth };
