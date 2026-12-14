/**
 * Окно «Удержания 1С» в «Справочнике» «Зарплаты» (миграция 413), только чтение: что 1С прислала за месяц, что учтено в
 * «Остатке к выплате» и почему нет. Права — как у «Реестров ФСС» и «Ведомостей 1С»: canViewPayouts1cJournal (весь штат).
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import {
  DEDUCTIONS_JOURNAL_MAX_MONTHS,
  getDeductions1cJournal,
  listDeductions1cMonths,
} from '../services/payroll/payroll-1c-deductions.journal.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');
const monthsQuerySchema = z.object({
  months: z.string().max(200).transform(value => [...new Set(value.split(',').map(month => month.trim()).filter(Boolean))].sort())
    .pipe(z.array(monthSchema).min(1, 'Выберите месяц')
      .max(DEDUCTIONS_JOURNAL_MAX_MONTHS, `Не больше ${DEDUCTIONS_JOURNAL_MAX_MONTHS} месяцев`)),
});
const NO_JOURNAL = { success: false, error: 'Удержания 1С доступны только при доступе ко всему штату' };
const EXPORT_SHEET = { sheetName: 'Удержания 1С', tableName: 'Deductions1c' } as const;

/** GET /api/payroll/deductions-1c/months — месяцы со снимками. */
const months = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    res.json({ success: true, data: await listDeductions1cMonths() });
  } catch (err) {
    // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
    console.error('payrollDeductions1c.months error:', err instanceof Error ? err.name : 'unknown');
    res.status(500).json({ success: false, error: 'Ошибка получения месяцев удержаний 1С' });
  }
};

/** GET /api/payroll/deductions-1c?months=YYYY-MM,… — снимки, строки и препятствия месяцев. */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const { months: selected } = monthsQuerySchema.parse(req.query);
    res.json({ success: true, data: await getDeductions1cJournal(selected) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
      return;
    }
    // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
    console.error('payrollDeductions1c.get error:', err instanceof Error ? err.name : 'unknown');
    res.status(500).json({ success: false, error: 'Ошибка получения удержаний 1С' });
  }
};

/** POST /api/payroll/deductions-1c/export — xlsx окна ровно как на экране. */
const exportTable = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    await sendTableSnapshotXlsx(res, req.body, EXPORT_SHEET);
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
      return;
    }
    // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
    console.error('payrollDeductions1c.exportTable error:', err instanceof Error ? err.name : 'unknown');
    res.status(500).json({ success: false, error: 'Ошибка выгрузки удержаний 1С' });
  }
};

export const payrollDeductions1cController = { months, get, exportTable };
