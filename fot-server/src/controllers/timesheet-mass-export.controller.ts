import { Response } from 'express';
import ExcelJS from 'exceljs';
import archiver from 'archiver';
import type { AuthenticatedRequest } from '../types/index.js';
import { query } from '../config/postgres.js';
import { resolveRequestDataScope, resolveScopedDepartmentIds } from '../services/data-scope.service.js';
import {
  fetchTimesheetDataForDepartment,
  type TimesheetExportGrouping,
  type TimesheetExportHalf,
  type TimesheetExportPresentation,
  type TimesheetExportRangeArg,
} from '../services/timesheet-export.service.js';
import {
  listScopedMembersByDepartment,
  listScopedMembershipCandidates,
  resolveTimesheetDateRange,
  resolveTimesheetPeriodRange,
} from '../services/timesheet-department-assignments.service.js';
import {
  build1CObjectTimesheetWorkbook,
  build1CTimesheetWorkbook,
  buildObjectTimesheetSheet,
  buildTimesheetSheet,
  listObjectExportTargets,
  sanitizeSheetName,
  writeTimesheetWorkbookBuffer,
} from '../services/timesheet-excel.service.js';
import { buildUnified1CWorkbookWithRows } from '../services/timesheet-1c-unified.service.js';
import { buildUnified1CExport } from '../services/timesheet-unified-export.service.js';
import { createObjectsExportTrace, fetchTimesheetDataForObjectIds } from '../services/timesheet-objects-export.service.js';
import {
  classifyDepartmentCandidates,
  classifyObjectCandidates,
  recordUnified1CExport,
} from '../services/timesheet-1c-export-log.service.js';
import type { IExportRosterTrace } from '../services/timesheet-export.service.js';
import { listBrigadeSupervisorEmployeeIdsForDepartments } from './timesheet-assigned-export.controller.js';
import { isDepartmentMonthAllowed, monthAccessFromUser, DEPARTMENT_MONTH_FORBIDDEN_MESSAGE } from '../utils/timesheet-month-access.js';

const MONTH_NAMES = ['', 'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

const normalizeGrouping = (value: unknown): TimesheetExportGrouping => (
  value === 'objects' ? 'objects' : 'employees'
);

const normalizePresentation = (value: unknown): TimesheetExportPresentation => (
  value === 'manager' ? 'manager' : 'hr'
);

const normalizeBoolean = (value: unknown): boolean => (
  value === true || value === 'true' || value === 1 || value === '1'
);

const getPresentationFileSuffix = (presentation: TimesheetExportPresentation): string => (
  presentation === 'manager' ? '_Руководитель' : ''
);

/** POST /api/timesheet/export-mass  body: { month, department_ids, half?|from?/to?, ... } */
export async function exportTimesheetMass(req: AuthenticatedRequest, res: Response) {
  try {
    const { month, department_ids, half, from, to, group_by, presentation, export_as_1c } = req.body;

    if (!month || typeof month !== 'string') {
      return res.status(400).json({ success: false, error: 'Параметр month обязателен' });
    }
    if (!Array.isArray(department_ids) || department_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один отдел' });
    }
    const scope = await resolveRequestDataScope(req);
    if (!scope || scope === 'self') {
      return res.status(403).json({ success: false, error: 'Недостаточно прав для массового экспорта табелей' });
    }
    const requestedDepartmentIds = [...new Set(
      department_ids
        .map((value: unknown) => typeof value === 'string' ? value : null)
        .filter((value): value is string => Boolean(value)),
    )];
    const scopedDepartmentIds = await resolveScopedDepartmentIds(req, requestedDepartmentIds);
    if (scope === 'department' && scopedDepartmentIds.length !== requestedDepartmentIds.length) {
      return res.status(403).json({ success: false, error: 'В массовый экспорт можно включать только назначенные бригады' });
    }
    if (scopedDepartmentIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один отдел' });
    }

    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr);
    const mon = parseInt(monthStr);
    if (scope === 'department' && Number.isFinite(year) && Number.isFinite(mon) && !isDepartmentMonthAllowed(year, mon, monthAccessFromUser(req.user))) {
      return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
    }
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const hasRange = typeof from === 'string' && typeof to === 'string'
      && isoDate.test(from) && isoDate.test(to) && to >= from;
    const exportHalf: TimesheetExportHalf = half === 'H1' || half === 'H2' || half === 'FULL'
      ? half
      : 'FULL';
    const rangeArg: TimesheetExportRangeArg = hasRange
      ? { startDate: from as string, endDate: to as string }
      : exportHalf;
    const exportGrouping = normalizeGrouping(group_by);
    const exportPresentation = normalizePresentation(presentation);
    const exportAs1C = normalizeBoolean(export_as_1c);
    const displayMode = exportPresentation === 'manager' ? 'capped_to_schedule' : 'actual';
    const daysInMonth = new Date(year, mon, 0).getDate();
    let segmentSuffix = '';
    if (hasRange) {
      const sd = Number((from as string).slice(-2));
      const ed = Number((to as string).slice(-2));
      segmentSuffix = `_${sd}-${ed}`;
    } else if (exportHalf !== 'FULL') {
      segmentSuffix = `_${exportHalf === 'H1' ? '1-15' : `16-${daysInMonth}`}`;
    }
    const presentationSuffix = getPresentationFileSuffix(exportPresentation);
    const templateSuffix = exportAs1C ? '_1С' : '';

    const zipPrefix = exportGrouping === 'objects' ? 'Табели_по_объектам' : 'Табели';
    const zipFileName = `${zipPrefix}${templateSuffix}_${MONTH_NAMES[mon]}_${year}${segmentSuffix}${presentationSuffix}.zip`
      .replace(/[\/\\?%*:|"<>]/g, '_');

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition',
      `attachment; filename="${encodeURIComponent(zipFileName)}"; filename*=UTF-8''${encodeURIComponent(zipFileName)}`);

    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.pipe(res);

    // «Как в 1С»: не проходящие по СКУДу (без единого сигнала за период) в файл
    // не попадают; начальники участков — exempt (их строка сохраняется). Обычные
    // выгрузки (Факт/урезанный/утверждённые без галочки) — полный состав.
    const rosterOptions = exportAs1C
      ? {
          excludeZeroActivity: true,
          exemptEmployeeIds: await listBrigadeSupervisorEmployeeIdsForDepartments(scopedDepartmentIds),
        }
      : undefined;

    // Обрабатываем по 5 отделов параллельно
    const CONCURRENCY = 5;
    const usedNames = new Set<string>();

    for (let i = 0; i < scopedDepartmentIds.length; i += CONCURRENCY) {
      const batch = scopedDepartmentIds.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        batch.map((deptId: string) => fetchTimesheetDataForDepartment(
          month, deptId, rangeArg, displayMode, displayMode === 'actual', { ...rosterOptions, fillPlannedDismissal: true },
        )),
      );

      for (const data of results) {
        if (exportGrouping === 'objects') {
          for (const target of listObjectExportTargets(data)) {
            const wb = exportAs1C
              ? await build1CObjectTimesheetWorkbook(sanitizeSheetName(target.object_name), data, target)
              : new ExcelJS.Workbook();

            if (!exportAs1C) {
              buildObjectTimesheetSheet(wb, sanitizeSheetName(target.object_name), data, target);
            }

            const buf = await writeTimesheetWorkbookBuffer(wb);

            let baseName = `${data.departmentName}_${target.object_name}_${MONTH_NAMES[mon]}_${year}`
              .replace(/[\/\\?%*:|"<>]/g, '_');
            baseName += segmentSuffix;
            baseName += templateSuffix;
            baseName += presentationSuffix;
            if (usedNames.has(baseName)) {
              let suffix = 2;
              while (usedNames.has(`${baseName}_${suffix}`)) suffix++;
              baseName = `${baseName}_${suffix}`;
            }
            usedNames.add(baseName);

            archive.append(buf, { name: `${baseName}.xlsx` });
          }
          continue;
        }

        const wb = exportAs1C
          ? await build1CTimesheetWorkbook(sanitizeSheetName(data.departmentName), data)
          : new ExcelJS.Workbook();

        if (!exportAs1C) {
          buildTimesheetSheet(wb, sanitizeSheetName(data.departmentName), data);
        }

        const buf = await writeTimesheetWorkbookBuffer(wb);

        let baseName = `${data.departmentName}_${MONTH_NAMES[mon]}_${year}`
          .replace(/[\/\\?%*:|"<>]/g, '_');
        baseName += segmentSuffix;
        baseName += templateSuffix;
        baseName += presentationSuffix;
        if (usedNames.has(baseName)) {
          let suffix = 2;
          while (usedNames.has(`${baseName}_${suffix}`)) suffix++;
          baseName = `${baseName}_${suffix}`;
        }
        usedNames.add(baseName);

        archive.append(buf, { name: `${baseName}.xlsx` });
      }
    }

    await archive.finalize();
  } catch (err) {
    console.error('timesheet.exportMass error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Ошибка массового экспорта' });
    }
  }
}

/** POST /api/timesheet/export-mass-unified  body: { month, department_ids, half?|from?/to? } */
export async function exportTimesheetMassUnified(req: AuthenticatedRequest, res: Response) {
  try {
    const { month, department_ids, half, from, to } = req.body;

    if (!month || typeof month !== 'string') {
      return res.status(400).json({ success: false, error: 'Параметр month обязателен' });
    }
    if (!Array.isArray(department_ids) || department_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один отдел' });
    }
    const scope = await resolveRequestDataScope(req);
    if (!scope || scope === 'self') {
      return res.status(403).json({ success: false, error: 'Недостаточно прав для массового экспорта табелей' });
    }
    const requestedDepartmentIds = [...new Set(
      department_ids
        .map((value: unknown) => typeof value === 'string' ? value : null)
        .filter((value): value is string => Boolean(value)),
    )];
    const scopedDepartmentIds = await resolveScopedDepartmentIds(req, requestedDepartmentIds);
    if (scope === 'department' && scopedDepartmentIds.length !== requestedDepartmentIds.length) {
      return res.status(403).json({ success: false, error: 'В массовый экспорт можно включать только назначенные бригады' });
    }
    if (scopedDepartmentIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один отдел' });
    }

    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr);
    const mon = parseInt(monthStr);
    if (scope === 'department' && Number.isFinite(year) && Number.isFinite(mon) && !isDepartmentMonthAllowed(year, mon, monthAccessFromUser(req.user))) {
      return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
    }
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const hasRange = typeof from === 'string' && typeof to === 'string'
      && isoDate.test(from) && isoDate.test(to) && to >= from;
    const exportHalf: TimesheetExportHalf = half === 'H1' || half === 'H2' || half === 'FULL'
      ? half
      : 'FULL';
    const rangeArg: TimesheetExportRangeArg = hasRange
      ? { startDate: from as string, endDate: to as string }
      : exportHalf;
    const daysInMonth = new Date(year, mon, 0).getDate();
    let segmentSuffix = '';
    if (hasRange) {
      const sd = Number((from as string).slice(-2));
      const ed = Number((to as string).slice(-2));
      segmentSuffix = `_${sd}-${ed}`;
    } else if (exportHalf !== 'FULL') {
      segmentSuffix = `_${exportHalf === 'H1' ? '1-15' : `16-${daysInMonth}`}`;
    }

    // Период (тот же расчёт, что внутри fetchTimesheetDataForEmployees) — нужен для
    // выборки членства по отделам.
    const periodRange = hasRange
      ? resolveTimesheetDateRange(month, from as string, to as string)
      : resolveTimesheetPeriodRange(month, exportHalf);
    if (!periodRange) {
      return res.status(400).json({ success: false, error: 'Некорректный период экспорта' });
    }
    const { startDate, endDate } = periodRange;

    // Членство по ВСЕМ выбранным отделам — ОДНИМ bulk-запросом (employee_id → один отдел).
    // Снимает O(числа отделов) N+1 (прежде ~5 запросов на отдел) и дубли строк
    // (сотрудник под каждым предком). Тяжёлая посещаемость — тоже один раз ниже.
    const tMembers = Date.now();
    // Снимок членства без фильтра допуска — только для журнала выгрузок: состав файла
    // по-прежнему задаёт listScopedMembersByDepartment.
    const [memberByEmp, membershipCandidates] = await Promise.all([
      listScopedMembersByDepartment(scopedDepartmentIds, startDate, endDate),
      listScopedMembershipCandidates(scopedDepartmentIds, startDate, endDate),
    ]);

    // Сборка файла — общий helper (тот же код обслуживает экспорт со страницы «Табель»).
    // exempt — объединение начальников участков ВСЕХ выбранных бригад (до нарезки по
    // отделам, иначе «пустой» начальник выпал бы из среза своей бригады).
    const tFetch = Date.now();
    const rosterTrace: IExportRosterTrace = { ineligibleIds: [], zeroActivityIds: [] };
    const built = await buildUnified1CExport({
      month,
      rangeArg,
      memberByEmp,
      exemptEmployeeIds: await listBrigadeSupervisorEmployeeIdsForDepartments(scopedDepartmentIds),
      scopeDeptIds: scopedDepartmentIds,
      personOriginEmployeeIds: new Set<number>(),
    }, rosterTrace);
    const { buffer, rows } = built;
    console.log(`[export-mass-unified] depts=${scopedDepartmentIds.length} emp=${memberByEmp.size} bytes=${buffer.length} | members=${tFetch - tMembers}ms build=${Date.now() - tFetch}ms total=${Date.now() - tMembers}ms`);

    const fileName = `Единый_1С_${MONTH_NAMES[mon]}_${year}${segmentSuffix}.xlsx`
      .replace(/[\/\\?%*:|"<>]/g, '_');

    // Журнал выгрузок (миграция 308) — до заголовков ответа: не записался — файла нет.
    await recordUnified1CExport(req, req.user.id, {
      source: 'hr_departments',
      month,
      periodStart: startDate,
      periodEnd: endDate,
      departmentIds: scopedDepartmentIds,
      fileName,
      buffer,
      rows,
      candidates: classifyDepartmentCandidates({
        candidates: membershipCandidates,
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
    console.error('timesheet.exportMassUnified error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Ошибка единого экспорта для 1С' });
    }
  }
}

/** POST /api/timesheet/export-objects-unified  body: { month, object_ids, half?|from?/to?, department_ids? } */
export async function exportTimesheetObjectsUnified(req: AuthenticatedRequest, res: Response) {
  try {
    const { month, object_ids, half, from, to, department_ids } = req.body;

    if (!month || typeof month !== 'string') {
      return res.status(400).json({ success: false, error: 'Параметр month обязателен' });
    }
    if (!Array.isArray(object_ids) || object_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один объект' });
    }

    const scope = await resolveRequestDataScope(req);
    if (!scope || scope === 'self') {
      return res.status(403).json({ success: false, error: 'Недостаточно прав для экспорта табелей по объектам' });
    }

    const requestedObjectIds = [...new Set(
      object_ids
        .map((value: unknown) => typeof value === 'string' ? value : null)
        .filter((value): value is string => Boolean(value)),
    )];

    if (requestedObjectIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Нужно выбрать хотя бы один объект' });
    }

    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr);
    const mon = parseInt(monthStr);

    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    const hasRange = typeof from === 'string' && typeof to === 'string'
      && isoDate.test(from) && isoDate.test(to) && to >= from;
    const exportHalf: TimesheetExportHalf = half === 'H1' || half === 'H2' || half === 'FULL'
      ? half
      : 'FULL';
    const rangeArg: TimesheetExportRangeArg = hasRange
      ? { startDate: from as string, endDate: to as string }
      : exportHalf;
    const daysInMonth = new Date(year, mon, 0).getDate();
    let segmentSuffix = '';
    if (hasRange) {
      const sd = Number((from as string).slice(-2));
      const ed = Number((to as string).slice(-2));
      segmentSuffix = `_${sd}-${ed}`;
    } else if (exportHalf !== 'FULL') {
      segmentSuffix = `_${exportHalf === 'H1' ? '1-15' : `16-${daysInMonth}`}`;
    }

    // Период — тот же расчёт, что внутри fetchTimesheetDataForObjectIds; нужен журналу выгрузок.
    const periodRange = hasRange
      ? resolveTimesheetDateRange(month, from as string, to as string)
      : resolveTimesheetPeriodRange(month, exportHalf);
    if (!periodRange) {
      return res.status(400).json({ success: false, error: 'Некорректный период экспорта' });
    }

    const deptIdFilter = Array.isArray(department_ids) && department_ids.length > 0
      ? [...new Set(department_ids.filter((v): v is string => typeof v === 'string'))]
      : undefined;

    const exportTrace = createObjectsExportTrace();
    const collected = await fetchTimesheetDataForObjectIds(month, requestedObjectIds, rangeArg, deptIdFilter, exportTrace);

    // Политика агрегированных режимов: закреплённые за запрошенными объектами (режим
    // «object») идут одной строкой с адресом объекта — их часы принадлежат ему независимо
    // от проходов; «текущая деятельность» и закреплённые за другими объектами исключаются,
    // иначе человек, попавший в выборку по одному проходу, получил бы все месячные часы.
    const { workbook, rows } = await buildUnified1CWorkbookWithRows(mon, year, collected, {
      pinnedObjectIds: new Set(requestedObjectIds),
    });
    const buffer = await writeTimesheetWorkbookBuffer(workbook);

    // Получаем названия объектов для имени файла
    const objectNames = await (async () => {
      if (requestedObjectIds.length === 0) return '';
      try {
        const rows = await query<{ name: string }>(
          'SELECT DISTINCT name FROM skud_objects WHERE id = ANY($1::uuid[]) ORDER BY name',
          [requestedObjectIds],
        );
        if (rows.length === 1) {
          return rows[0].name;
        } else if (rows.length > 1) {
          return rows.slice(0, 2).map((r: { name: string }) => r.name).join('_') + (rows.length > 2 ? '_и_др' : '');
        }
      } catch {
        // Если ошибка БД, используем стандартное имя без объектов
      }
      return '';
    })();

    const objectNamePart = objectNames ? `_${objectNames}` : '';
    const fileName = `Единый_1С_по_объектам${objectNamePart}_${MONTH_NAMES[mon]}_${year}${segmentSuffix}.xlsx`
      .replace(/[\/\\?%*:|"<>]/g, '_');

    // Журнал выгрузок (миграция 308) — до заголовков ответа: не записался — файла нет.
    await recordUnified1CExport(req, req.user.id, {
      source: 'hr_objects',
      month,
      periodStart: periodRange.startDate,
      periodEnd: periodRange.endDate,
      departmentFilterIds: deptIdFilter ?? [],
      objectIds: requestedObjectIds,
      fileName,
      buffer,
      rows,
      candidates: classifyObjectCandidates({
        trace: exportTrace,
        rowEmployeeIds: new Set(rows.map(row => row.oneCRow.employeeId)),
      }),
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',
      `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
  } catch (err) {
    console.error('timesheet.exportObjectsUnified error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Ошибка экспорта табелей по объектам' });
    }
  }
}
