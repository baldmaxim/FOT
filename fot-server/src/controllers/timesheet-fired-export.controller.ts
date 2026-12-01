import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';
import { resolveAccessibleDepartmentIds } from '../services/data-scope.service.js';
import { resolveTimesheetPeriodRange, type ITimesheetPeriodRange } from '../services/timesheet-department-assignments.service.js';
import { listBrigadeSupervisorEmployeeIdsForDepartments } from '../services/brigade-supervisors.service.js';
import { listFiredInMonth } from '../services/timesheet-fired-export.service.js';
import { buildUnified1CExport } from '../services/timesheet-unified-export.service.js';
import { classifyDepartmentCandidates, recordUnified1CExport } from '../services/timesheet-1c-export-log.service.js';
import type { IExportRosterTrace } from '../services/timesheet-export.service.js';
import { isDepartmentMonthAllowed, monthAccessFromUser, DEPARTMENT_MONTH_FORBIDDEN_MESSAGE } from '../utils/timesheet-month-access.js';

// Вкладка «Уволенные» в «Табели HR»: список уволенных за месяц и «Единый файл для 1С» по выбранным.

const MONTH_NAMES = ['', 'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

interface IFiredRequestContext {
  month: string;
  period: ITimesheetPeriodRange;
  accessible: string[] | 'all';
}

/** Общая проверка GET и POST: месяц целиком, скоуп отделов, окно месяцев для отдельского скоупа. */
async function resolveFiredRequest(
  req: AuthenticatedRequest,
  res: Response,
  monthValue: unknown,
): Promise<IFiredRequestContext | null> {
  const month = typeof monthValue === 'string' ? monthValue : '';
  const period = MONTH_RE.test(month) ? resolveTimesheetPeriodRange(month, 'FULL') : null;
  if (!period) {
    res.status(400).json({ success: false, error: 'Параметр month обязателен (формат YYYY-MM)' });
    return null;
  }
  const accessible = await resolveAccessibleDepartmentIds(req);
  if (accessible !== 'all' && accessible.length === 0) {
    res.status(403).json({ success: false, error: 'Недостаточно прав для выгрузки табелей уволенных' });
    return null;
  }
  if (accessible !== 'all' && !isDepartmentMonthAllowed(period.year, period.month, monthAccessFromUser(req.user))) {
    res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
    return null;
  }
  return { month, period, accessible };
}

/** GET /api/timesheet/fired?month=YYYY-MM — уволенные в месяце (их нет в общем «Едином 1С»). */
export async function listTimesheetFired(req: AuthenticatedRequest, res: Response) {
  try {
    const ctx = await resolveFiredRequest(req, res, req.query.month);
    if (!ctx) return;
    const data = await listFiredInMonth(ctx.period.startDate, ctx.accessible);
    res.json({ success: true, data });
  } catch (err) {
    console.error('timesheet.listFired error:', err);
    res.status(500).json({ success: false, error: 'Не удалось загрузить уволенных' });
  }
}

/** POST /api/timesheet/export-fired-unified  body: { month, employee_ids } — «Единый файл для 1С» по уволенным. */
export async function exportTimesheetFiredUnified(req: AuthenticatedRequest, res: Response) {
  try {
    const { month: monthValue, employee_ids } = req.body ?? {};
    const ctx = await resolveFiredRequest(req, res, monthValue);
    if (!ctx) return;
    const { month, period, accessible } = ctx;

    const requested = new Set(
      (Array.isArray(employee_ids) ? employee_ids : [])
        .map((value: unknown) => Number(value))
        .filter((id: number) => Number.isInteger(id) && id > 0),
    );
    // Выбор — только из списка вкладки: чужие отделы и не уволенные в месяце отбрасываются.
    const selected = (await listFiredInMonth(period.startDate, accessible))
      .filter(employee => requested.has(employee.employee_id));
    if (selected.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы одного уволенного за этот месяц' });
    }

    const memberByEmp = new Map<number, string | null>(selected.map(employee => [employee.employee_id, employee.department_id]));
    const departmentIds = [...new Set(selected.map(employee => employee.department_id))];
    const isAll = accessible === 'all';

    // Перевод внутри месяца до увольнения: каждая часть — в свой отдел. Полный доступ — все части
    // (person-origin), отдельский — только части в доступных отделах, как в общем файле.
    const tStart = Date.now();
    const rosterTrace: IExportRosterTrace = { ineligibleIds: [], zeroActivityIds: [] };
    const built = await buildUnified1CExport({
      month,
      rangeArg: 'FULL',
      memberByEmp,
      exemptEmployeeIds: await listBrigadeSupervisorEmployeeIdsForDepartments(departmentIds),
      scopeDeptIds: isAll ? departmentIds : accessible,
      personOriginEmployeeIds: isAll ? new Set(memberByEmp.keys()) : new Set<number>(),
      rosterMode: 'fired_in_month',
    }, rosterTrace);
    const { buffer, rows } = built;
    console.log(`[export-fired-unified] emp=${memberByEmp.size} rows=${rows.length} bytes=${buffer.length} total=${Date.now() - tStart}ms`);

    // Все выбранные из одного отдела — его название в имени файла (так же называет файл фронт).
    const departmentName = departmentIds.length === 1 ? selected[0].department_name.trim() : '';
    const departmentPart = departmentName ? `_${departmentName}` : '';
    const fileName = `Единый_1С_уволенные${departmentPart}_${MONTH_NAMES[period.month]}_${period.year}.xlsx`
      .replace(/[/\\?%*:|"<>]/g, '_');

    // Журнал выгрузок (миграции 308, 387) — до заголовков ответа: не записался — файла нет.
    // Кандидаты — только выбранные: снятые галочки не потеря отбора.
    await recordUnified1CExport(req, req.user.id, {
      source: 'hr_fired',
      month,
      periodStart: period.startDate,
      periodEnd: period.endDate,
      departmentIds,
      fileName,
      buffer,
      rows,
      candidates: classifyDepartmentCandidates({
        candidates: selected.map(employee => ({
          employeeId: employee.employee_id,
          departmentId: employee.department_id,
          source: 'dismissal' as const,
          notArchived: true,
          firedEligible: true,
          notExcluded: true,
        })),
        memberByEmp,
        bucketedEmployeeIds: built.bucketedEmployeeIds,
        roster: rosterTrace,
        dataEmployeeIds: built.dataEmployeeIds,
        rowEmployeeIds: new Set(rows.map(row => row.oneCRow.employeeId)),
      }),
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',
      `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  } catch (err) {
    console.error('timesheet.exportFiredUnified error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Ошибка единого экспорта уволенных для 1С' });
    }
  }
}
