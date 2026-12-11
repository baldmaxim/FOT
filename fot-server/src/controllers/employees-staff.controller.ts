/**
 * «Управление кадрами»: комментарий к сотруднику, счётчики «устроены/уволены с начала месяца»
 * и выгрузка текущей таблицы. Фильтр — общий со списком (employees-staff-filter.helpers).
 */
import type { Response } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction } from '../config/postgres.js';
import { auditService } from '../services/audit.service.js';
import { canAccessEmployeeInScope } from '../services/data-scope.service.js';
import { loadMainObjects } from '../services/employee-main-object-snapshot.service.js';
import { saveStaffComment, STAFF_COMMENT_MAX_LENGTH } from '../services/employee-staff-comment.service.js';
import { MAX_EXPORT_EMPLOYEES } from '../services/employees-export.service.js';
import {
  buildStaffViewWorkbook,
  parseStaffViewColumns,
  type IStaffViewExportRow,
} from '../services/employees-staff-view-excel.service.js';
import { buildStaffSiteFacetJoinSql, createStaffSqlContext, type IStaffSqlContext } from '../services/staff-site.service.js';
import { countStaffCategories, loadStaffCategorySources, type StaffCategory } from '../services/staff-category.service.js';
import { loadAutoInactiveDepartmentIds, workingConditionSql } from '../services/employee-inactive.service.js';
import { sanitizeExportFileName } from '../services/skud-export.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { escapeLike } from '../utils/search.utils.js';
import { resolveExportPeriod } from './employees-export.controller.js';
import {
  appendStaffCategoryCondition,
  appendStaffFioSearch,
  buildStaffBaseFilter,
  parseStaffPeriod,
  parseStaffStatus,
  periodConditionSql,
  resolveMonthRange,
  appendStaffStatusCondition,
} from './employees-staff-filter.helpers.js';
import {
  appendColumnFilters,
  countActiveColumnFilters,
  parseStaffColumnFilters,
  STAFF_VALUE_FILTER_COLUMNS,
  StaffFilterUnavailableError,
  type IStaffColumnFilters,
  type StaffFilterColumn,
  type StaffValueFilterColumn,
} from './employees-staff-column-filters.helpers.js';
import {
  buildSortOrderSql,
  buildStaffSortKeySql,
  parseStaffSort,
  StaffSortUnavailableError,
} from './employees-staff-sort.helpers.js';

const staffCommentBodySchema = z.object({
  comment: z.string().max(STAFF_COMMENT_MAX_LENGTH * 2).transform(value => value.trim())
    .refine(value => value.length <= STAFF_COMMENT_MAX_LENGTH, { message: `Не более ${STAFF_COMMENT_MAX_LENGTH} символов` }),
  // Обязательное поле: null — клиент видел отсутствие комментария.
  expected_updated_at: z.string().min(1).max(64).nullable(),
});

const SECTION_LABELS: Record<string, string> = {
  su10: 'СУ-10', sm: 'СМ', brigades: 'Бригады', contractors: 'Подрядные', all: 'Все',
};
const STATUS_LABELS: Record<string, string> = {
  active: 'Действующие', working: 'Активные', fired: 'Уволенные', all: 'Все', excluded: 'Исключённые',
};
const CATEGORY_LABELS: Record<StaffCategory, string> = { itr: 'ИТР', worker: 'Рабочие' };

const formatFileDay = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** Фильтры столбцов в WHERE; фильтр по объекту без снимка — 409, false (ответ уже отправлен). */
async function appendColumnFiltersOr409(
  res: Response,
  whereParts: string[],
  params: unknown[],
  filters: IStaffColumnFilters,
  ctx: IStaffSqlContext,
  exclude?: StaffFilterColumn,
): Promise<boolean> {
  try {
    await appendColumnFilters(whereParts, params, filters, { exclude, ctx });
    return true;
  } catch (error) {
    if (error instanceof StaffFilterUnavailableError) {
      res.status(409).json({ success: false, error: error.message, code: 'FILTER_UNAVAILABLE' });
      return false;
    }
    throw error;
  }
}

const COLUMN_VALUES_LIMIT = 300;

export const employeesStaffController = {
  /**
   * GET /api/employees/column-values?column=… — варианты значений столбца для фильтра в заголовке
   * с количеством. Считаются по всем фильтрам экрана, кроме фильтра самого столбца (как автофильтр Excel).
   * «Участок» — по отдельным начальникам: сотрудник отдела двух начальников считается у каждого.
   */
  async getColumnValues(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const column = req.query.column;
      if (typeof column !== 'string' || !(STAFF_VALUE_FILTER_COLUMNS as readonly string[]).includes(column)) {
        res.status(400).json({ success: false, error: 'Некорректный столбец', code: 'INVALID_COLUMN' });
        return;
      }
      const statusParsed = parseStaffStatus(req.query.status);
      if (!statusParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный статус', code: 'INVALID_STATUS' });
        return;
      }
      const periodParsed = parseStaffPeriod(req.query.period);
      if (!periodParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный период', code: 'INVALID_PERIOD' });
        return;
      }
      const columnFilters = parseStaffColumnFilters(req.query.cf);
      if (!columnFilters.ok) {
        res.status(400).json({ success: false, error: 'Некорректные фильтры столбцов', code: 'INVALID_COLUMN_FILTERS' });
        return;
      }
      const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';

      const filter = await buildStaffBaseFilter(req);
      if (filter.kind === 'error') {
        res.status(filter.status).json(filter.body);
        return;
      }
      if (filter.kind === 'empty') {
        res.json({ success: true, data: { values: [], truncated: false } });
        return;
      }
      const { whereParts, params } = filter;
      const ctx = createStaffSqlContext();
      await appendStaffStatusCondition(whereParts, params, statusParsed.value);
      if (periodParsed.value) whereParts.push(periodConditionSql(periodParsed.value, resolveMonthRange(), params));
      const valueColumn = column as StaffValueFilterColumn;
      if (!(await appendColumnFiltersOr409(res, whereParts, params, columnFilters.filters, ctx, valueColumn))) return;
      await appendStaffFioSearch(whereParts, params, filter.search);
      await appendStaffCategoryCondition(whereParts, params, filter.category);

      let valuesSql: string;
      try {
        valuesSql = valueColumn === 'site'
          ? `SELECT site.label AS value FROM employees ${buildStaffSiteFacetJoinSql(await ctx.siteIndex(), params)}`
          : `SELECT ${await buildStaffSortKeySql(valueColumn, params, ctx)} AS value FROM employees`;
      } catch (err) {
        if (err instanceof StaffSortUnavailableError) {
          res.status(409).json({ success: false, error: 'Фильтр по объекту недоступен: снимок объектов ещё не рассчитан', code: 'FILTER_UNAVAILABLE' });
          return;
        }
        throw err;
      }
      let searchSql = '';
      if (search) {
        params.push(`%${escapeLike(search, 100)}%`);
        searchSql = `WHERE v.value ILIKE $${params.length}`;
      }
      params.push(COLUMN_VALUES_LIMIT + 1);

      const rows = await query<{ value: string | null; count: number | string }>(
        `SELECT v.value, count(*)::int AS count
           FROM (${valuesSql} WHERE ${whereParts.join(' AND ')}) v
          ${searchSql}
          GROUP BY v.value
          ORDER BY v.value ASC NULLS LAST
          LIMIT $${params.length}`,
        params,
      );
      const truncated = rows.length > COLUMN_VALUES_LIMIT;
      res.json({
        success: true,
        data: {
          values: (truncated ? rows.slice(0, COLUMN_VALUES_LIMIT) : rows).map(row => ({ value: row.value, count: Number(row.count) })),
          truncated,
        },
      });
    } catch (error) {
      console.error('Get column values error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить значения столбца' });
    }
  },

  /** PUT /api/employees/:id/staff-comment { comment, expected_updated_at } */
  async updateStaffComment(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const employeeId = Number(req.params.id);
      if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
        res.status(400).json({ success: false, error: 'Некорректный id сотрудника' });
        return;
      }
      const parsed = staffCommentBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0]?.message ?? 'Некорректные данные', code: 'VALIDATION_ERROR' });
        return;
      }
      if (!(await canAccessEmployeeInScope(req, employeeId))) {
        res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
        return;
      }

      const result = await saveStaffComment({
        req,
        userId: req.user.id,
        employeeId,
        comment: parsed.data.comment,
        expectedUpdatedAt: parsed.data.expected_updated_at,
      });
      if (result.status === 'not_found') {
        res.status(404).json({ success: false, error: 'Сотрудник не найден' });
        return;
      }
      if (result.status === 'conflict') {
        res.status(409).json({
          success: false,
          error: 'Комментарий уже изменили — проверьте актуальный текст',
          code: 'STAFF_COMMENT_CONFLICT',
          data: { current: result.current },
        });
        return;
      }
      res.json({
        success: true,
        data: {
          changed: result.changed,
          comment: result.current?.comment ?? null,
          updated_at: result.current?.updated_at ?? null,
          updated_by_name: result.current?.updated_by_name ?? null,
        },
      });
    } catch (error) {
      console.error('Update staff comment error:', error);
      res.status(500).json({ success: false, error: 'Не удалось сохранить комментарий' });
    }
  },

  /** GET /api/employees/month-movement — устроены/уволены с 1-го числа по текущим фильтрам (без статуса). */
  async getMonthMovement(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const range = resolveMonthRange();
      const columnFilters = parseStaffColumnFilters(req.query.cf);
      if (!columnFilters.ok) {
        res.status(400).json({ success: false, error: 'Некорректные фильтры столбцов', code: 'INVALID_COLUMN_FILTERS' });
        return;
      }
      const filter = await buildStaffBaseFilter(req);
      if (filter.kind === 'error') {
        res.status(filter.status).json(filter.body);
        return;
      }
      if (filter.kind === 'empty') {
        res.json({ success: true, data: { month_start: range.monthStart, today: range.today, hired: 0, fired: 0 } });
        return;
      }
      const { whereParts, params } = filter;
      if (!(await appendColumnFiltersOr409(res, whereParts, params, columnFilters.filters, createStaffSqlContext()))) return;
      // «Устроены» открывает вкладку «Активные»: принятые считаются тем же условием (без неактивных, миграция 381),
      // иначе чип и таблица разошлись бы.
      const workingSql = workingConditionSql('', params, await loadAutoInactiveDepartmentIds());
      params.push(range.monthStart);
      const fromIdx = params.length;
      params.push(range.today);
      const toIdx = params.length;
      const hiredSql = `${workingSql} AND hire_date BETWEEN $${fromIdx}::date AND $${toIdx}::date`;
      const firedSql = `employment_status = 'fired' AND dismissal_date BETWEEN $${fromIdx}::date AND $${toIdx}::date`;
      // Своё множество — принятые и уволенные за месяц: по нему же решается допуск опечатки в поиске.
      whereParts.push(`((${hiredSql}) OR (${firedSql}))`);
      await appendStaffFioSearch(whereParts, params, filter.search);
      // Выбранная группа плашки: чип ведёт в таблицу с той же группой.
      await appendStaffCategoryCondition(whereParts, params, filter.category);
      const row = await queryOne<{ hired: number | string; fired: number | string }>(
        `SELECT count(*) FILTER (WHERE ${hiredSql})::int AS hired,
                count(*) FILTER (WHERE ${firedSql})::int AS fired
           FROM employees
          WHERE ${whereParts.join(' AND ')}`,
        params,
      );
      res.json({
        success: true,
        data: {
          month_start: range.monthStart,
          today: range.today,
          hired: Number(row?.hired ?? 0),
          fired: Number(row?.fired ?? 0),
        },
      });
    } catch (error) {
      console.error('Get month movement error:', error);
      res.status(500).json({ success: false, error: 'Не удалось посчитать движение сотрудников' });
    }
  },

  /**
   * GET /api/employees/category-counts — разбивка таблицы на ИТР / Рабочие (плашка в шапке).
   * WHERE собирается в том же порядке, что у списка (respondEmployeesPage): база → статус → период → фильтры
   * столбцов → поиск по ФИО, поэтому total равен числу строк вкладки, а сумма категорий — total.
   * Выбранную группу (?category=) разбивка не применяет: иначе две другие кнопки показали бы нули. Список с группой
   * добавляет её после поиска (appendStaffCategoryCondition) — его total равен числу на кнопке группы.
   */
  async getCategoryCounts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const statusParsed = parseStaffStatus(req.query.status);
      if (!statusParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный статус', code: 'INVALID_STATUS' });
        return;
      }
      const periodParsed = parseStaffPeriod(req.query.period);
      if (!periodParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный период', code: 'INVALID_PERIOD' });
        return;
      }
      const columnFilters = parseStaffColumnFilters(req.query.cf);
      if (!columnFilters.ok) {
        res.status(400).json({ success: false, error: 'Некорректные фильтры столбцов', code: 'INVALID_COLUMN_FILTERS' });
        return;
      }
      const filter = await buildStaffBaseFilter(req);
      if (filter.kind === 'error') {
        res.status(filter.status).json(filter.body);
        return;
      }
      if (filter.kind === 'empty') {
        res.json({ success: true, data: { total: 0, itr: 0, worker: 0, other: 0 } });
        return;
      }
      const { whereParts, params } = filter;
      await appendStaffStatusCondition(whereParts, params, statusParsed.value);
      if (periodParsed.value) whereParts.push(periodConditionSql(periodParsed.value, resolveMonthRange(), params));
      if (!(await appendColumnFiltersOr409(res, whereParts, params, columnFilters.filters, createStaffSqlContext()))) return;
      await appendStaffFioSearch(whereParts, params, filter.search);
      const counts = await countStaffCategories(whereParts, params, await loadStaffCategorySources());
      res.json({ success: true, data: counts });
    } catch (error) {
      console.error('Get staff category counts error:', error);
      res.status(500).json({ success: false, error: 'Не удалось посчитать ИТР / Рабочие' });
    }
  },

  /** GET /api/employees/export-view — xlsx текущей таблицы (фильтры, статус, период, сортировка, видимые столбцы). */
  async exportView(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const statusParsed = parseStaffStatus(req.query.status);
      if (!statusParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный статус', code: 'INVALID_STATUS' });
        return;
      }
      const periodParsed = parseStaffPeriod(req.query.period);
      if (!periodParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный период', code: 'INVALID_PERIOD' });
        return;
      }
      const sortParsed = parseStaffSort(req.query);
      if (!sortParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректная сортировка', code: 'INVALID_SORT' });
        return;
      }
      const columnFilters = parseStaffColumnFilters(req.query.cf);
      if (!columnFilters.ok) {
        res.status(400).json({ success: false, error: 'Некорректные фильтры столбцов', code: 'INVALID_COLUMN_FILTERS' });
        return;
      }
      const columnsParsed = parseStaffViewColumns(req.query.columns);
      if (!columnsParsed.ok) {
        res.status(400).json({ success: false, error: 'Некорректный список столбцов', code: 'INVALID_COLUMNS' });
        return;
      }
      const { columns } = columnsParsed;
      const sort = sortParsed.sort ?? { key: 'name' as const, dir: 'asc' as const };
      const status = statusParsed.value;
      const period = periodParsed.value;

      const filter = await buildStaffBaseFilter(req);
      if (filter.kind === 'error') {
        res.status(filter.status).json(filter.body);
        return;
      }
      if (filter.kind === 'empty') {
        res.status(400).json({ success: false, error: 'Сотрудников для выгрузки не найдено', code: 'NO_DATA' });
        return;
      }
      const { whereParts, params } = filter;
      const ctx = createStaffSqlContext();
      await appendStaffStatusCondition(whereParts, params, status);
      if (period) whereParts.push(periodConditionSql(period, resolveMonthRange(), params));
      if (!(await appendColumnFiltersOr409(res, whereParts, params, columnFilters.filters, ctx))) return;
      await appendStaffFioSearch(whereParts, params, filter.search);
      await appendStaffCategoryCondition(whereParts, params, filter.category);

      let sortKeySql: string;
      try {
        sortKeySql = await buildStaffSortKeySql(sort.key, params, ctx);
      } catch (err) {
        if (err instanceof StaffSortUnavailableError) {
          res.status(409).json({ success: false, error: err.message, code: 'SORT_UNAVAILABLE' });
          return;
        }
        throw err;
      }
      // Те же выражения, что у сортировки, — значения в файле совпадают с порядком строк.
      const scheduleSql = await buildStaffSortKeySql('schedule', params, ctx);
      // «Признак», как на экране, — только во «Все»: на «Активных» и «Уволенных» он у всех одинаковый.
      const withSign = status === 'all';
      // «Дата увольнения», как на экране, — только в «Уволенных».
      const withDismissal = status === 'fired';
      const signSql = withSign ? await buildStaffSortKeySql('sign', params, ctx) : 'NULL::text';
      const siteSql = columns.includes('site') ? await buildStaffSortKeySql('site', params, ctx) : 'NULL::text';
      params.push(MAX_EXPORT_EMPLOYEES + 1);

      const rows = await query<{
        id: number; full_name: string | null; hire_date: string | null; dismissal_date: string | null;
        birth_date: string | null; department_name: string | null; site_name: string | null; position_name: string | null;
        schedule_name: string | null; staff_comment: string | null; sign: string | null;
      }>(
        `SELECT s.id, s.full_name, s.hire_date, s.dismissal_date, s.birth_date, s.department_name, s.site_name, s.position_name,
                s.schedule_name, s.staff_comment, s.sign
           FROM (SELECT employees.id, employees.full_name,
                        to_char(employees.hire_date, 'YYYY-MM-DD') AS hire_date,
                        to_char(employees.dismissal_date, 'YYYY-MM-DD') AS dismissal_date,
                        to_char(employees.birth_date, 'YYYY-MM-DD') AS birth_date,
                        (SELECT d.name FROM org_departments d WHERE d.id = employees.org_department_id) AS department_name,
                        ${siteSql} AS site_name,
                        (SELECT p.name FROM positions p WHERE p.id = employees.position_id) AS position_name,
                        ${scheduleSql} AS schedule_name,
                        (SELECT c.comment FROM employee_staff_comments c WHERE c.employee_id = employees.id) AS staff_comment,
                        ${signSql} AS sign,
                        ${sortKeySql} AS sort_key
                   FROM employees
                  WHERE ${whereParts.join(' AND ')}) s
          ${buildSortOrderSql('s', sort.dir)}
          LIMIT $${params.length}`,
        params,
      );

      if (rows.length === 0) {
        res.status(400).json({ success: false, error: 'Сотрудников для выгрузки не найдено', code: 'NO_DATA' });
        return;
      }
      if (rows.length > MAX_EXPORT_EMPLOYEES) {
        res.status(400).json({
          success: false,
          error: `Слишком много сотрудников для выгрузки (более ${MAX_EXPORT_EMPLOYEES}).`,
          code: 'EXPORT_TOO_LARGE',
        });
        return;
      }

      // Объекты считаются только для выбранного столбца: расчёт тяжёлый, а в файл не попадёт.
      const objects = columns.includes('main_object')
        ? await loadMainObjects(rows.map(row => Number(row.id)), resolveExportPeriod())
        : null;
      const exportRows: IStaffViewExportRow[] = rows.map(row => ({
        fullName: row.full_name ?? '',
        department: row.department_name ?? '',
        site: row.site_name ?? '',
        position: row.position_name ?? '',
        hireDate: row.hire_date,
        dismissalDate: row.dismissal_date,
        birthDate: row.birth_date,
        schedule: row.schedule_name ?? '',
        object: objects?.objects.get(Number(row.id)) ?? '',
        comment: row.staff_comment ?? '',
        sign: row.sign ?? '',
      }));
      const buffer = Buffer.from(await buildStaffViewWorkbook(exportRows, columns, { withSign, withDismissal }).xlsx.writeBuffer());

      const section = typeof req.query.section === 'string' && req.query.section ? req.query.section : 'all';
      const today = resolveMonthRange().today;
      const categoryPart = filter.category ? `_${CATEGORY_LABELS[filter.category]}` : '';
      const fileName = sanitizeExportFileName(
        `Сотрудники_${SECTION_LABELS[section] ?? 'Все'}_${STATUS_LABELS[status] ?? 'Все'}${categoryPart}_${formatFileDay(today)}.xlsx`,
      );

      // Строгий аудит до отправки файла: ошибка записи — 500 без файла.
      await withTransaction(async client => {
        await auditService.logFromRequestWithClient(client, req, req.user.id, 'EXPORT_EMPLOYEES_VIEW', {
          details: {
            kind: 'staff_view',
            count: exportRows.length,
            section,
            department_id: filter.departmentId,
            search: typeof req.query.search === 'string' ? req.query.search.trim() || null : null,
            schedule_id: typeof req.query.schedule_id === 'string' ? req.query.schedule_id || null : null,
            status,
            period,
            category: filter.category ?? null,
            sort: sort.key,
            dir: sort.dir,
            columns,
            object_source: objects?.source ?? null,
            column_filters: countActiveColumnFilters(columnFilters.filters) > 0 ? columnFilters.filters : null,
          },
        });
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      );
      res.send(buffer);
    } catch (error) {
      console.error('Export staff view error:', error);
      res.status(500).json({ success: false, error: 'Ошибка формирования выгрузки' });
    }
  },
};
