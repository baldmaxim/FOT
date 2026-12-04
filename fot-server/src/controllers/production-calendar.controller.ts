import type { Response } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { emitDomainChange } from '../services/realtime-broadcast.service.js';
import { markClosedApprovalsForScheduleChange } from '../services/schedule-change-reconcile.js';

/** Поля месяца календаря, от которых зависят часы табеля и норма. */
const CALENDAR_HOURS_FIELDS = ['norm_days', 'norm_hours', 'holidays', 'mandatory_holidays', 'pre_holidays'] as const;

const calendarHoursChanged = (
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): boolean => CALENDAR_HOURS_FIELDS.some(field => (
  JSON.stringify(before?.[field] ?? null) !== JSON.stringify(after?.[field] ?? null)
));

const dateArraySchema = z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional();

const updateSchema = z.object({
  norm_days: z.number().int().min(0).max(31),
  norm_hours: z.number().min(0).max(800),
  holidays: dateArraySchema,
  mandatory_holidays: dateArraySchema,
  pre_holidays: dateArraySchema,
});

/** GET /api/production-calendar?year=YYYY */
const getByYear = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const year = parseInt(req.query.year as string);
    if (isNaN(year)) {
      res.status(400).json({ success: false, error: 'Параметр year обязателен' });
      return;
    }

    const data = await query(
      `SELECT year, month, norm_days, norm_hours, holidays, mandatory_holidays, pre_holidays, is_custom, updated_by, updated_at
         FROM production_calendar
        WHERE year = $1
        ORDER BY month ASC`,
      [year],
    );
    res.json({ success: true, data });
  } catch (err) {
    console.error('production-calendar.getByYear error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения календаря' });
  }
};

/** PUT /api/production-calendar/:year/:month */
const update = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const year = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    if (isNaN(year) || isNaN(month) || month < 1 || month > 12) {
      res.status(400).json({ success: false, error: 'Некорректные параметры year/month' });
      return;
    }

    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      console.error('production-calendar.update validation failed:', JSON.stringify(parsed.error.issues), 'body:', JSON.stringify(req.body));
      const summary = parsed.error.issues
        .map(i => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      res.status(400).json({ success: false, error: `Невалидные данные: ${summary}`, issues: parsed.error.issues });
      return;
    }

    const updatedBy = req.user.employee_id ?? null;
    const nowIso = new Date().toISOString();

    const monthKey = `${year}-${String(month).padStart(2, '0')}`;
    const monthEnd = `${monthKey}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
    // Изменился месяц календаря (праздники, норма) — закрытые подачи месяца пересобираются у всех.
    const data = await withTransaction(async client => {
      const before = (await client.query<Record<string, unknown>>(
        'SELECT * FROM production_calendar WHERE year = $1 AND month = $2 FOR UPDATE',
        [year, month],
      )).rows[0];
      const saved = (await client.query<Record<string, unknown>>(
        `INSERT INTO production_calendar
           (year, month, norm_days, norm_hours, is_custom, updated_by, updated_at,
            holidays, mandatory_holidays, pre_holidays)
         VALUES ($1, $2, $3, $4, true, $5, $6, $7::date[], $8::date[], $9::date[])
         ON CONFLICT (year, month) DO UPDATE SET
           norm_days = EXCLUDED.norm_days,
           norm_hours = EXCLUDED.norm_hours,
           is_custom = EXCLUDED.is_custom,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at,
           holidays = EXCLUDED.holidays,
           mandatory_holidays = EXCLUDED.mandatory_holidays,
           pre_holidays = EXCLUDED.pre_holidays
         RETURNING *`,
        [
          year,
          month,
          parsed.data.norm_days,
          parsed.data.norm_hours,
          updatedBy,
          nowIso,
          parsed.data.holidays ?? [],
          parsed.data.mandatory_holidays ?? [],
          parsed.data.pre_holidays ?? [],
        ],
      )).rows[0];
      if (calendarHoursChanged(before, saved)) {
        await markClosedApprovalsForScheduleChange(client, { employeeIds: 'all', range: { from: `${monthKey}-01`, to: monthEnd } });
      }
      return saved ?? null;
    });

    emitDomainChange({
      event: 'production_calendar:changed',
      broadcast: true,
      payload: { year, month, action: 'update' },
    });

    res.json({ success: true, data });
  } catch (err) {
    console.error('production-calendar.update error:', err);
    res.status(500).json({ success: false, error: 'Ошибка обновления календаря' });
  }
};

export const productionCalendarController = { getByYear, update };
