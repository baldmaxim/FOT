/**
 * Админ-контроллер подрядчиков: массовый выпуск нумерованных пропусков
 * в Sigur, привязка пользователя-подрядчика к организации (зеркало
 * replaceUserCompanies), список заявок на согласовании и их применение
 * к Sigur (не транзакционно — алгоритм в approveSubmission).
 */
import type { Response } from 'express';
import * as Sentry from '@sentry/node';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, execute, withTransaction } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { auditService, AUDIT_ACTIONS } from '../services/audit.service.js';
import { hasOrgWideAccountAccess } from '../services/org-wide-account-access.service.js';
import {
  ensureContractorSectionAccess,
  ensureSubmissionsAccess,
  ensureOtitbAccess,
  hasContractorPageGrant,
  CONTRACTOR_SECTION_PAGE_KEY,
} from './contractor-access-gate.js';
import { emitDomainChange } from '../services/realtime-broadcast.service.js';
import { getAllRoles, getRoleByCode } from '../services/roles-cache.service.js';
import {
  getContractorOrgs,
  getOrgSigurDepartmentId,
  getContractorUserIdsForOrg,
  ContractorScopeError,
} from '../services/contractor-scope.service.js';
import { notificationService } from '../services/notification.service.js';
import { pushService } from '../services/push.service.js';
import { getContractorRootId, isContractorSigurDryRun } from '../config/contractor.js';
import {
  activeStaffSql,
  isActiveStaffEmployee,
  isActiveStaffProfile,
  STAFF_DISMISS_FORBIDDEN_MESSAGE,
  STAFF_PASS_REVOKE_FORBIDDEN_MESSAGE,
} from '../services/contractor-staff-guard.service.js';
import { withSigurProfileGuard } from '../services/blacklist.service.js';
import {
  renamePassHolder,
  renameHolderBodySchema,
  RenameHolderError,
} from '../services/contractor-pass-rename.service.js';
import { resolveEffectivePageAccess } from '../services/access-control.service.js';
import { escapeLike } from '../utils/search.utils.js';
import { buildFioSearch, fioConditionSql, withFioFallback, type FioSearchMode } from '../utils/fio-search.utils.js';
import { sigurService } from '../services/sigur.service.js';
import {
  createSigurEmployee,
  updateSigurEmployee,
  deleteSigurEmployee,
} from '../services/sigur-live-employees-crud.service.js';
import {
  getOrgDocumentDownloadUrl,
  listOrgDocuments,
} from '../services/contractor-documents.service.js';
import {
  normalizeDocSql,
  docsBodySchema,
  docColumnsSql,
  mergeUnsentDocFields,
  normalizeDocsPayload,
  recordDocHistoryIfChanged,
  resetPassDocuments,
  EXTRA_ID_FIELDS,
  isDocsComplete,
  findOrgDocDuplicate,
  duplicateMessage,
  CONTRACTOR_DOCUMENT_DUPLICATE,
  CONTRACTOR_DOCUMENTS_INCOMPLETE,
  type IDocHistoryPass,
} from '../services/contractor-docs.service.js';
import {
  assignSigurEmployeeCardBinding,
  replaceSigurEmployeeAccessPoints,
  deriveCardW26,
} from '../services/sigur-live-cards.service.js';
import { resolveAccessPointNamesToIds } from '../services/contractor-access.service.js';
import { enqueueRevoke, computeSubmissionStatus } from '../services/contractor-pool.service.js';
import {
  ensurePassProfileReady,
  findUnissuedPassByProfile,
} from '../services/contractor-pass-profile.service.js';
import {
  applyDismissalImmediately,
  loadEmployeeLifecycleRow,
  getHttpErrorStatus,
  getHttpErrorCode,
  getErrorMessage,
} from './employee-lifecycle.controller.js';
import { employeeCache } from '../services/employee-cache.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import {
  buildContractorDocsWorkbook,
  type IContractorDocsExportRow,
} from '../services/contractor-docs-export.service.js';
import { getInternalAccessPoints } from '../services/skud-shared.service.js';
import {
  OT_CONTRACTOR_KINDS,
  otTrainingsFor,
  type OtTrainingKind,
} from '../services/ot-training.service.js';
import {
  archiveInductedPerson,
  countInductionByOrg,
  createInductedPerson,
  listAllInducted,
  listInductedByOrg,
  updateInductedPerson,
  OtTrainingKindError,
  type OtTrainingsPatch,
} from '../services/contractor-induction.service.js';
import {
  countIdlePassesByOrg,
  fetchIdleContractorPasses,
  IDLE_PASS_DAYS,
} from '../services/contractor-pass-idle.service.js';

/** Даты обучения: ключ отсутствует — вид не трогаем, null — снять дату. */
const otTrainingsSchema = z.record(
  z.enum(OT_CONTRACTOR_KINDS as [OtTrainingKind, ...OtTrainingKind[]]),
  z.string().date('Некорректная дата').nullable(),
);

const createInductedSchema = z.object({
  org_department_id: z.string().uuid(),
  full_name: z.string().trim().min(2).max(200),
  trainings: otTrainingsSchema.optional(),
  // deprecated: одиночная дата старого фронта = вводный инструктаж.
  inducted_on: z.string().date('Некорректная дата').optional(),
}).superRefine((v, ctx) => {
  const fromTrainings = v.trainings?.introductory;
  // Молча выбрать одно из двух значений нельзя — это тихая потеря данных.
  if (v.inducted_on && fromTrainings !== undefined && fromTrainings !== v.inducted_on) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Дата вводного инструктажа передана дважды с разными значениями',
    });
  }
});

const updateInductedSchema = z.object({
  full_name: z.string().trim().min(2).max(200).optional(),
  trainings: otTrainingsSchema.optional(),
  expected_updated_at: z.string().min(1, 'Не передана ревизия записи'),
}).refine(
  v => v.full_name !== undefined || v.trainings !== undefined,
  'Нечего сохранять',
);

/** Старое одиночное поле сводим к виду introductory (значения уже сверены схемой). */
const mergeLegacyIntroductory = (
  trainings: OtTrainingsPatch | undefined,
  legacyDate: string | undefined,
): OtTrainingsPatch => {
  if (trainings) return trainings;
  return legacyDate ? { introductory: legacyDate } : {};
};

/** Дата обучения в будущем — та же проверка, что на вкладке своих сотрудников. */
const validateNotFuture = (trainings: OtTrainingsPatch): string | null => {
  const today = moscowTodayIso();
  for (const value of Object.values(trainings)) {
    if (value && value > today) return 'Дата обучения не может быть в будущем';
  }
  return null;
};

/** Общая обработка ожидаемых ошибок реестра. true — ответ уже отправлен. */
const handleInductionError = (error: unknown, res: Response, _fallback: string): boolean => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ success: false, error: error.errors[0]?.message ?? 'Некорректные данные' });
    return true;
  }
  if (error instanceof OtTrainingKindError) {
    res.status(400).json({ success: false, error: error.message });
    return true;
  }
  // Неверная дата на уровне PG (22007/22008) → 400, а не 500.
  const code = (error as { code?: string })?.code;
  if (code === '22007' || code === '22008') {
    res.status(400).json({ success: false, error: 'Некорректная дата' });
    return true;
  }
  return false;
};

/** Realtime: открытые вкладки ОТиТБ подхватывают правку без перезагрузки. Без ПДн. */
const emitInductionChanged = (orgId: string): void => {
  emitDomainChange({
    event: 'contractor_induction:changed',
    broadcast: true,
    payload: { orgId },
  });
};

/** Максимум сотрудников в одной активации (защита от таймаута массовой привязки в Sigur). */
const MAX_ACTIVATION_BATCH = 50;
/**
 * Параллельность обработки решений активации. HTTP к Sigur дополнительно троттлится глобальным
 * семафором SIGUR_MAX_CONCURRENCY (по умолчанию 3), а число одновременных DB-транзакций ограничено
 * этим значением — пул PG не исчерпывается.
 */
const ACTIVATION_CONCURRENCY = 5;

/** Обработать элементы с ограниченной параллельностью, сохраняя порядок результатов. */
async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (let i = cursor++; i < items.length; i = cursor++) {
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Привязка подрядчика к организации — операция над учётной записью без скоупа
 * отделов: системный админ или ключ /admin/users/accounts. Админ компании — нет.
 */
const ensureOrgWideAccountAccess = async (
  req: AuthenticatedRequest,
  res: Response,
  action: 'view' | 'edit',
): Promise<boolean> => {
  if (!(await hasOrgWideAccountAccess(req, action))) {
    res.status(403).json({ success: false, error: 'Доступно только администратору учётных записей' });
    return false;
  }
  return true;
};

/** Окно «использования» старых пропусков для статистики (последние N дней по СКУД). */
const OLD_PASS_USAGE_WINDOW_DAYS = 14;

/** W26, выведенный из сохранённого card_uid (формула FOT) — для сверки с Sigur. */
const decodeW26 = (uid: unknown): string | null => {
  if (typeof uid !== 'string' || !uid.trim()) return null;
  try {
    return deriveCardW26(uid).w26;
  } catch {
    return null;
  }
};

/** Ошибка валидации периода статистики (date_from/date_to) → 400, отличима от ZodError. */
class StatsPeriodValidationError extends Error {}

/** Дата формата YYYY-MM-DD, календарно существующая (round-trip через Date, UTC). */
const isValidIsoDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (y < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * Парсит период статистики из query (?date_from=&date_to=, обе границы опциональны).
 * Бросает StatsPeriodValidationError при неверном формате/несуществующей дате/from > to.
 */
const parseStatsPeriod = (
  q: AuthenticatedRequest['query'],
): { dateFrom: string | null; dateTo: string | null } => {
  const read = (key: string): string | null => {
    const raw = typeof q[key] === 'string' ? (q[key] as string).trim() : '';
    if (!raw) return null;
    if (!isValidIsoDate(raw)) throw new StatsPeriodValidationError(`Некорректная дата ${key}`);
    return raw;
  };
  const dateFrom = read('date_from');
  const dateTo = read('date_to');
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new StatsPeriodValidationError('Начало периода позже конца');
  }
  return { dateFrom, dateTo };
};

/** Потолок окна просмотра проходов по пропуску, календарных дней (включительно). */
const PASS_EVENTS_MAX_WINDOW_DAYS = 92;
/** Окно по умолчанию, если период не задан: сегодня по МСК и 13 предыдущих дней. */
const PASS_EVENTS_DEFAULT_WINDOW_DAYS = 14;
/** Потолок числа отдаваемых событий: сверх него отвечаем truncated и прячем часы. */
const PASS_EVENTS_MAX_ROWS = 2000;

/**
 * Сдвиг ISO-даты на N дней через UTC-компоненты. `new Date('YYYY-MM-DD')`
 * не используем: он парсится как UTC-полночь, но арифметика через локальные
 * геттеры даёт разъезд на сутки в зонах западнее Гринвича.
 */
const shiftIsoDate = (iso: string, days: number): string => {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
};

/** Число календарных дней в отрезке [from, to] включительно. */
const isoDaysInclusive = (from: string, to: string): number => {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
};

/**
 * Период для просмотра проходов по пропуску. В отличие от parseStatsPeriod здесь
 * границы обязаны быть заданы обе: недостающую достраиваем сами, «сегодня» берём
 * по Москве (moscowTodayIso), а не по UTC и не по зоне клиента.
 *  • обе пусты        → [сегодня − 13 дней, сегодня];
 *  • только date_from → [date_from, min(date_from + 13 дней, сегодня)];
 *  • только date_to   → [date_to − 13 дней, date_to].
 * Окно больше PASS_EVENTS_MAX_WINDOW_DAYS дней — ошибка (92 валидно, 93 нет).
 */
const parsePassEventsPeriod = (
  q: AuthenticatedRequest['query'],
): { dateFrom: string; dateTo: string } => {
  const read = (key: string): string | null => {
    const raw = typeof q[key] === 'string' ? (q[key] as string).trim() : '';
    if (!raw) return null;
    if (!isValidIsoDate(raw)) throw new StatsPeriodValidationError(`Некорректная дата ${key}`);
    return raw;
  };
  const rawFrom = read('date_from');
  const rawTo = read('date_to');
  const today = moscowTodayIso();
  const span = PASS_EVENTS_DEFAULT_WINDOW_DAYS - 1;

  let dateFrom: string;
  let dateTo: string;
  if (rawFrom && rawTo) {
    dateFrom = rawFrom;
    dateTo = rawTo;
  } else if (rawFrom) {
    const candidate = shiftIsoDate(rawFrom, span);
    // date_from в будущем: не схлопываем период в отрицательный, отдаём один день.
    dateTo = candidate > today ? (rawFrom > today ? rawFrom : today) : candidate;
    dateFrom = rawFrom;
  } else if (rawTo) {
    dateTo = rawTo;
    dateFrom = shiftIsoDate(rawTo, -span);
  } else {
    dateTo = today;
    dateFrom = shiftIsoDate(today, -span);
  }

  if (dateFrom > dateTo) throw new StatsPeriodValidationError('Начало периода позже конца');
  if (isoDaysInclusive(dateFrom, dateTo) > PASS_EVENTS_MAX_WINDOW_DAYS) {
    throw new StatsPeriodValidationError(`Период больше ${PASS_EVENTS_MAX_WINDOW_DAYS} дней`);
  }
  return { dateFrom, dateTo };
};

/** Суффикс периода для имени xlsx-файла (зеркален фронтовому в PassStatsModal). */
const statsPeriodFileSuffix = (dateFrom: string | null, dateTo: string | null): string => {
  if (dateFrom && dateTo) return `_${dateFrom}_${dateTo}`;
  if (dateFrom) return `_с_${dateFrom}`;
  if (dateTo) return `_по_${dateTo}`;
  return '';
};

/** Строка статистики пропусков по одному подрядчику. */
interface IContractorPassStatsRow {
  org_department_id: string;
  /** Выдано новых номерных пропусков (все, кроме окончательно отозванных). */
  issued_new: number;
  /** Активные новые номерные пропуска (профиль разблокирован в Sigur). */
  active_new: number;
  /** Старые «белые» пропуска — сотрудники в папке подрядчика без нового номерного пропуска. */
  old_total: number;
  /** Из них реально использовались (проходы по СКУД за окно OLD_PASS_USAGE_WINDOW_DAYS). */
  old_used: number;
}

/**
 * Статистика пропусков по списку подрядчиков (org_department_id[]).
 * Считается одним запросом для всех переданных организаций.
 *   • Новые номерные пропуска — таблица contractor_passes.
 *   • Старые «белые» — активные сотрудники в папке подрядчика (employees.org_department_id),
 *     чей sigur_employee_id НЕ закреплён за действующим номерным пропуском.
 *   • «Используются старые» — наличие событий skud_events за последние OLD_PASS_USAGE_WINDOW_DAYS дней
 *     (skud_events.employee_id ссылается на локальный employees.id).
 *   • Период (dateFrom/dateTo, МСК-даты): фильтрует ТОЛЬКО issued_new — по дате одобрения
 *     текущего держателя (contractor_pass_holders.approved_at). Без периода issued_new —
 *     все неотозванные слоты (в т.ч. пустые assigned), как раньше. active_new/old_* —
 *     снапшот «на сейчас», период на них не влияет.
 */
const fetchContractorPassStats = async (
  orgIds: string[],
  dateFrom: string | null = null,
  dateTo: string | null = null,
): Promise<IContractorPassStatsRow[]> => {
  if (orgIds.length === 0) return [];
  return query<IContractorPassStatsRow>(
    `WITH orgs AS (
       SELECT unnest($1::uuid[]) AS id
     ),
     pass_stats AS (
       SELECT p.org_department_id AS oid,
              count(*) FILTER (
                WHERE p.status <> 'revoked'
                  AND (
                    ($3::date IS NULL AND $4::date IS NULL)
                    OR EXISTS (
                      SELECT 1 FROM contractor_pass_holders h
                       WHERE h.pass_id = p.id
                         AND h.valid_until IS NULL
                         AND h.approved_at IS NOT NULL
                         AND ($3::date IS NULL OR (h.approved_at AT TIME ZONE 'Europe/Moscow')::date >= $3::date)
                         AND ($4::date IS NULL OR (h.approved_at AT TIME ZONE 'Europe/Moscow')::date <= $4::date)
                    )
                  )
              ) AS issued_new,
              count(*) FILTER (WHERE p.is_active) AS active_new
         FROM contractor_passes p
        WHERE p.org_department_id = ANY($1::uuid[])
        GROUP BY p.org_department_id
     ),
     old_white AS (
       SELECT e.org_department_id AS oid, e.id AS emp_id
         FROM employees e
        WHERE e.org_department_id = ANY($1::uuid[])
          AND e.employment_status = 'active'
          AND NOT e.is_archived
          AND NOT EXISTS (
            SELECT 1 FROM contractor_passes cp
             WHERE cp.org_department_id = e.org_department_id
               AND cp.sigur_employee_id = e.sigur_employee_id
               AND cp.status <> 'revoked'
          )
     ),
     old_stats AS (
       SELECT ow.oid,
              count(*) AS old_total,
              count(*) FILTER (
                WHERE EXISTS (
                  SELECT 1 FROM skud_events se
                   WHERE se.employee_id = ow.emp_id
                     AND se.event_date >= CURRENT_DATE - $2::int
                )
              ) AS old_used
         FROM old_white ow
        GROUP BY ow.oid
     )
     SELECT o.id::text AS org_department_id,
            COALESCE(ps.issued_new, 0)::int AS issued_new,
            COALESCE(ps.active_new, 0)::int AS active_new,
            COALESCE(os.old_total, 0)::int  AS old_total,
            COALESCE(os.old_used, 0)::int   AS old_used
       FROM orgs o
       LEFT JOIN pass_stats ps ON ps.oid = o.id
       LEFT JOIN old_stats  os ON os.oid = o.id`,
    [orgIds, OLD_PASS_USAGE_WINDOW_DAYS, dateFrom, dateTo],
  );
};

/** Строка детализации выданного пропуска (текущий одобренный держатель). */
interface IContractorPassDetailRow {
  pass_id: string;
  org_name: string;
  pass_number: string;
  holder_name: string;
  card_uid: string | null;
  /** Дата выдачи = дата одобрения заявки (approved_at, МСК), YYYY-MM-DD. */
  issued_on: string;
}

/**
 * Детализация выданных пропусков: только пропуска с текущим ОДОБРЕННЫМ держателем
 * (contractor_pass_holders.valid_until IS NULL AND approved_at IS NOT NULL).
 * Период фильтрует по дате одобрения (МСК) — совпадает с issued_new при заданном периоде.
 */
const fetchContractorPassDetails = async (
  orgIds: string[],
  dateFrom: string | null = null,
  dateTo: string | null = null,
): Promise<IContractorPassDetailRow[]> => {
  if (orgIds.length === 0) return [];
  return query<IContractorPassDetailRow>(
    `SELECT p.id AS pass_id,
            COALESCE(od.name, '—') AS org_name,
            p.pass_number,
            COALESCE(h.holder_name, p.holder_name, '—') AS holder_name,
            p.card_uid,
            to_char(h.approved_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS issued_on
       FROM contractor_passes p
       JOIN contractor_pass_holders h
         ON h.pass_id = p.id AND h.valid_until IS NULL AND h.approved_at IS NOT NULL
       LEFT JOIN org_departments od ON od.id = p.org_department_id
      WHERE p.org_department_id = ANY($1::uuid[])
        AND p.status <> 'revoked'
        AND ($2::date IS NULL OR (h.approved_at AT TIME ZONE 'Europe/Moscow')::date >= $2::date)
        AND ($3::date IS NULL OR (h.approved_at AT TIME ZONE 'Europe/Moscow')::date <= $3::date)
      ORDER BY od.name, p.pass_number::int`,
    [orgIds, dateFrom, dateTo],
  );
};

/** Разбивка активных пропусков по точкам доступа (одна точка — одна строка). */
interface IContractorAccessPointStat {
  /** null — пропуска без точек доступа (пустой/отсутствующий access_point_names). */
  access_point_name: string | null;
  passes_count: number;
}

interface IContractorAccessPointStatsRow {
  org_department_id: string;
  /** Всего активных пропусков подрядчика — совпадает с active_new в сводке. */
  active_total: number;
  points: IContractorAccessPointStat[];
}

/** Столбец «Заблокирован» в Excel, как на экране: «06.11.2026, авто», «вручную» или «—». */
const formatIdleBlockedCell = (row: { idle_blocked_on: string | null; blocked_manually: boolean }): string => {
  if (row.idle_blocked_on) return `${row.idle_blocked_on.split('-').reverse().join('.')}, авто`;
  return row.blocked_manually ? 'вручную' : '—';
};

/**
 * Разбивка АКТИВНЫХ пропусков по точкам доступа — по строке на подрядчика (снапшот
 * contractor_passes.access_point_names, Sigur не дёргается). База — тот же фильтр
 * p.is_active, что даёт active_new в сводке, поэтому числа сходятся.
 * Один пропуск может входить в несколько точек → сумма passes_count > active_total.
 * Имена нормализуются btrim (в данных встречаются хвостовые пробелы), пропуска без точек
 * попадают в строку access_point_name = NULL и всегда стоят последними.
 * Организации без активных пропусков в выдачу не попадают.
 * Период на разбивку не влияет — как и на active_new, это состояние «на сейчас».
 */
const fetchContractorPassAccessPointStats = async (
  orgIds: string[],
): Promise<IContractorAccessPointStatsRow[]> => {
  if (orgIds.length === 0) return [];
  return query<IContractorAccessPointStatsRow>(
    `WITH active_passes AS (
       SELECT p.org_department_id AS oid, p.id, COALESCE(p.access_point_names, '{}'::text[]) AS names
         FROM contractor_passes p
        WHERE p.org_department_id = ANY($1::uuid[])
          AND p.is_active
     ),
     expanded AS (
       SELECT a.oid, a.id AS pass_id, ap.access_point_name
         FROM active_passes a
         LEFT JOIN LATERAL (
           SELECT DISTINCT btrim(u.name) AS access_point_name
             FROM unnest(a.names) AS u(name)
            WHERE NULLIF(btrim(u.name), '') IS NOT NULL
         ) ap ON true
     ),
     grouped AS (
       SELECT oid, access_point_name, count(DISTINCT pass_id)::int AS passes_count
         FROM expanded
        GROUP BY oid, access_point_name
     ),
     totals AS (
       SELECT oid, count(*)::int AS active_total FROM active_passes GROUP BY oid
     )
     SELECT t.oid::text AS org_department_id,
            t.active_total,
            COALESCE((
              SELECT jsonb_agg(
                       jsonb_build_object(
                         'access_point_name', g.access_point_name,
                         'passes_count', g.passes_count)
                       ORDER BY (g.access_point_name IS NULL), g.passes_count DESC, g.access_point_name)
                FROM grouped g WHERE g.oid = t.oid
            ), '[]'::jsonb) AS points
       FROM totals t`,
    [orgIds],
  );
};

/** Строка дубля-однофамильца (подрядный пропуск или штатный сотрудник). */
interface IDuplicateRow {
  source: 'contractor_pass' | 'employee';
  sigur_employee_id: number;
  employee_id: number | null;
  pass_id: string | null;
  full_name: string;
  place_name: string | null;
  pass_number: string | null;
  card_uid: string | null;
  access_point_names: string[] | null;
}

/**
 * Полные однофамильцы (точное совпадение ФИО) среди активных подрядных пропусков и сотрудников
 * в «Подрядных организациях», исключая переданные sigur_employee_id (только что активированные).
 * Действующие штатные (отдел вне дерева подрядчиков) не попадают ни строкой сотрудника, ни через
 * пропуск со штатным профилем: окно их не увольняет (contractor-staff-guard.service.ts).
 * Дедуп по sigur_employee_id с приоритетом подрядного пропуска (у него есть номер пропуска).
 */
async function findDuplicatesForNames(
  names: string[],
  excludeSigurIds: number[],
): Promise<IDuplicateRow[]> {
  const uniqueNames = [...new Set(names.map(n => (n ?? '').trim()).filter(Boolean))];
  if (uniqueNames.length === 0) return [];
  const contractorRootId = await getContractorRootId();

  const passRows = await query<{
    pass_id: string; sigur_employee_id: number; full_name: string;
    pass_number: string | null; access_point_names: string[] | null;
    card_uid: string | null; place_name: string | null; employee_id: number | null;
  }>(
    `SELECT p.id AS pass_id, p.sigur_employee_id,
            COALESCE(h.holder_name, p.holder_name) AS full_name,
            p.pass_number, p.access_point_names, p.card_uid,
            d.name AS place_name, e.id AS employee_id
       FROM contractor_passes p
       JOIN org_departments d ON d.id = p.org_department_id
       LEFT JOIN contractor_pass_holders h ON h.pass_id = p.id AND h.valid_until IS NULL
       LEFT JOIN employees e ON e.sigur_employee_id = p.sigur_employee_id
      WHERE COALESCE(h.holder_name, p.holder_name) = ANY($1::text[])
        AND (p.status = 'applied' OR p.is_active = true)
        AND p.sigur_employee_id IS NOT NULL
        AND p.sigur_employee_id <> ALL($2::bigint[])
        AND NOT EXISTS (
              SELECT 1 FROM employees se
               WHERE se.sigur_employee_id = p.sigur_employee_id AND ${activeStaffSql('se', '$3::uuid')})`,
    [uniqueNames, excludeSigurIds, contractorRootId],
  );

  const empRows = await query<{
    employee_id: number; sigur_employee_id: number; full_name: string; place_name: string | null;
  }>(
    `SELECT e.id AS employee_id, e.sigur_employee_id, e.full_name, od.name AS place_name
       FROM employees e
       LEFT JOIN org_departments od ON od.id = e.org_department_id
      WHERE e.full_name = ANY($1::text[])
        AND COALESCE(e.employment_status, 'active') <> 'fired'
        AND COALESCE(e.is_archived, false) = false
        AND e.sigur_employee_id IS NOT NULL
        AND e.sigur_employee_id <> ALL($2::bigint[])
        AND NOT ${activeStaffSql('e', '$3::uuid')}`,
    [uniqueNames, excludeSigurIds, contractorRootId],
  );

  // bigint-колонки приходят строкой из pg — приводим sigur_employee_id к number.
  const byId = new Map<number, IDuplicateRow>();
  for (const r of passRows) {
    const sid = Number(r.sigur_employee_id);
    if (!Number.isFinite(sid) || byId.has(sid)) continue;
    byId.set(sid, {
      source: 'contractor_pass',
      sigur_employee_id: sid,
      employee_id: r.employee_id ?? null,
      pass_id: r.pass_id,
      full_name: r.full_name,
      place_name: r.place_name ?? null,
      pass_number: r.pass_number ?? null,
      card_uid: r.card_uid ?? null,
      access_point_names: r.access_point_names ?? null,
    });
  }
  for (const r of empRows) {
    const sid = Number(r.sigur_employee_id);
    if (!Number.isFinite(sid) || byId.has(sid)) continue;
    byId.set(sid, {
      source: 'employee',
      sigur_employee_id: sid,
      employee_id: r.employee_id ?? null,
      pass_id: null,
      full_name: r.full_name,
      place_name: r.place_name ?? null,
      pass_number: null,
      card_uid: null,
      access_point_names: null,
    });
  }
  return [...byId.values()];
}

/**
 * SELECT строк «Мониторинга» (пропуск, держатель, документы, объекты). Общий для списка,
 * поиска и выгрузки документов в Excel — набор полей и правила одни. Дальше WHERE/ORDER.
 */
const MONITOR_BASE_SELECT = `
  SELECT p.id,
         p.pass_number,
         p.status,
         p.approval_status,
         p.is_active,
         to_char(h.idle_blocked_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS idle_blocked_on,
         p.sigur_employee_id,
         p.card_uid,
         COALESCE(h.holder_name, p.holder_name) AS holder_name,
         -- ФИО из «Управления кадрами» (копия Sigur) — только у одобренного и только
         -- при расхождении: у неодобренного профиль Sigur называется «Пропуск N».
         CASE
           WHEN p.approval_status = 'approved'
            AND btrim(COALESCE(e.full_name, '')) <> ''
            AND regexp_replace(btrim(e.full_name), '\\s+', ' ', 'g')
                IS DISTINCT FROM regexp_replace(btrim(COALESCE(h.holder_name, p.holder_name, '')), '\\s+', ' ', 'g')
           THEN regexp_replace(btrim(e.full_name), '\\s+', ' ', 'g')
         END AS employee_holder_name,
         od.name AS org_name,
         p.expires_at,
         p.access_point_names,
         p.submission_id,
         p.updated_at,
         p.passport_series_number,
         to_char(p.passport_issue_date, 'YYYY-MM-DD') AS passport_issue_date,
         to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date,
         p.citizenship,
         p.patent_number,
         to_char(p.patent_issue_date, 'YYYY-MM-DD') AS patent_issue_date,
         p.patent_blank_number,
         p.has_residence_permit,
         p.residence_permit_number,
         p.snils,
         p.inn,
         p.kig,
         p.position,
         COALESCE(
           (SELECT string_agg(o.name, ', ' ORDER BY o.name)
              FROM skud_objects o WHERE o.id = ANY(p.object_ids)),
           '') AS object_label
    FROM contractor_passes p
    LEFT JOIN contractor_pass_holders h
      ON h.pass_id = p.id AND h.valid_until IS NULL
    LEFT JOIN employees e
      ON e.sigur_employee_id = p.sigur_employee_id AND e.is_archived = false
    LEFT JOIN org_departments od ON od.id = p.org_department_id`;

export const contractorAdminController = {
  /** GET /orgs — список подрядных организаций. */
  async listOrgs(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const data = await getContractorOrgs();
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listOrgs error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить организации' });
    }
  },

  /**
   * GET /removals — заявки подрядчиков на удаление сотрудников
   * (contractor_roster.state='pending_remove'). Группировку по организациям
   * делает фронт. employee_id резолвится по sigur_employee_id (нужен для увольнения).
   */
  async listRemovals(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const data = await query(
        `SELECT r.id AS roster_id,
                r.org_department_id,
                od.name AS org_name,
                r.full_name,
                r.sigur_employee_id,
                r.removal_requested_at,
                e.id AS employee_id,
                e.employment_status
           FROM contractor_roster r
           JOIN org_departments od ON od.id = r.org_department_id
           LEFT JOIN employees e ON e.sigur_employee_id = r.sigur_employee_id
          WHERE r.state = 'pending_remove'
          ORDER BY od.name ASC, r.full_name ASC`,
      );
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listRemovals error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить заявки на удаление' });
    }
  },

  /** GET /removals/count — количество заявок на удаление (для бейджа вкладки). */
  async removalsCount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const row = await queryOne<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM contractor_roster WHERE state = 'pending_remove'`,
      );
      res.json({ success: true, data: { count: Number(row?.count ?? 0) } });
    } catch (error) {
      console.error('Contractor removalsCount error:', error);
      res.status(500).json({ success: false, error: 'Не удалось получить счётчик' });
    }
  },

  /**
   * POST /removals/:rosterId/approve — одобрить удаление сотрудника = уволить
   * его (как кнопка «Уволить» в «Управление кадрами»). Дата увольнения —
   * автоматически дата, когда подрядчик нажал «Удалить» (removal_requested_at),
   * без модалки выбора даты. Привязанный пропуск НЕ трогаем.
   */
  async approveRemoval(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const rosterId = z.string().uuid().parse(req.params.rosterId);

      const roster = await queryOne<{
        id: string; state: string; sigur_employee_id: number | null;
        removal_requested_at: string | null; full_name: string;
      }>(
        `SELECT id, state, sigur_employee_id,
                to_char(removal_requested_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS removal_requested_at,
                full_name
           FROM contractor_roster WHERE id = $1::uuid`,
        [rosterId],
      );
      if (!roster || roster.state !== 'pending_remove') {
        res.status(409).json({ success: false, error: 'Заявка на удаление недоступна' });
        return;
      }
      if (roster.sigur_employee_id == null) {
        res.status(409).json({ success: false, error: 'У сотрудника нет привязки к Sigur — увольнение невозможно' });
        return;
      }

      // Строка «Пропуск N» — профиль невыданного пропуска, а не человек: увольнение
      // унесло бы его в «Уволенные» Sigur, и следующее «Открыть» падало бы на 422.
      // Строку убираем из списка, профиль и пропуск не трогаем.
      const unissued = await findUnissuedPassByProfile(Number(roster.sigur_employee_id));
      if (unissued) {
        await execute(
          `UPDATE contractor_roster SET state = 'removed', updated_at = now() WHERE id = $1::uuid`,
          [rosterId],
        );
        console.log(
          `[approveRemoval] roster ${rosterId}: профиль ${roster.sigur_employee_id} — пропуск ${unissued.pass_number}, без увольнения`,
        );
        res.json({ success: true, data: { roster_id: rosterId, employee_id: null, dismissal_date: null } });
        return;
      }

      const emp = await queryOne<{ id: number }>(
        `SELECT id FROM employees WHERE sigur_employee_id = $1 LIMIT 1`,
        [roster.sigur_employee_id],
      );
      if (!emp) {
        res.status(409).json({ success: false, error: 'Сотрудник ещё не синхронизирован из Sigur — повторите позже' });
        return;
      }
      const employeeId = Number(emp.id);
      const existing = await loadEmployeeLifecycleRow(employeeId);
      if (!existing) {
        res.status(409).json({ success: false, error: 'Сотрудник не найден' });
        return;
      }

      // Профиль перешёл в штат СУ-10/СМ (Хотамов 2015: в списке подрядчика с июня, в бригаде с 16.09):
      // подрядчик лишь убирает человека из своего списка — строку закрываем, штатного не увольняем.
      if (existing.employment_status !== 'fired' && await isActiveStaffEmployee(employeeId)) {
        await execute(
          `UPDATE contractor_roster SET state = 'removed', updated_at = now() WHERE id = $1::uuid`,
          [rosterId],
        );
        console.log(
          `[approveRemoval] roster ${rosterId}: сотрудник ${employeeId} — штатный, убран из списка подрядчика без увольнения`,
        );
        res.json({ success: true, data: { roster_id: rosterId, employee_id: null, dismissal_date: null } });
        return;
      }

      // Дата увольнения = дата нажатия подрядчиком; не раньше даты найма.
      const today = new Date().toISOString().slice(0, 10);
      let dismissalDate = roster.removal_requested_at
        ? roster.removal_requested_at.slice(0, 10)
        : today;
      if (existing.hire_date && dismissalDate < existing.hire_date) {
        dismissalDate = today >= existing.hire_date ? today : existing.hire_date;
      }

      if (existing.employment_status !== 'fired') {
        // Событие истории пишет durable-операция увольнения (миграция 261).
        const { fromDepartmentId } = await applyDismissalImmediately({
          employeeId,
          existing,
          dismissalDate,
          userId: req.user.id,
          source: 'contractor_admin',
          // Перевод в штат в ту же секунду: проверка под блокировкой строки → 409, заявка остаётся.
          rejectStaff: true,
        });
        employeeCache.invalidate(employeeId);
        await auditService.logFromRequest(req, req.user.id, 'FIRE_EMPLOYEE', {
          entityType: 'employee',
          entityId: String(employeeId),
          details: { source: 'contractor_removal', dismissal_date: dismissalDate, roster_id: rosterId, from_department_id: fromDepartmentId },
        });
      }

      await execute(
        `UPDATE contractor_roster SET state = 'removed', updated_at = now() WHERE id = $1::uuid`,
        [rosterId],
      );

      res.json({ success: true, data: { roster_id: rosterId, employee_id: employeeId, dismissal_date: dismissalDate } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректный id заявки' });
        return;
      }
      const httpStatus = getHttpErrorStatus(error);
      if (httpStatus) {
        res.status(httpStatus).json({
          success: false,
          error: getErrorMessage(error, 'Не удалось уволить сотрудника'),
          ...(getHttpErrorCode(error) ? { code: getHttpErrorCode(error) } : {}),
        });
        return;
      }
      // Пересечение периодов назначений — data-condition, как в fire(): 409, не шумим в Sentry.
      if (getErrorMessage(error, '').includes('Overlapping employee_assignments period')) {
        console.warn('[approveRemoval] overlapping assignment periods', { rosterId: req.params.rosterId });
        res.status(409).json({
          success: false,
          error: 'У сотрудника пересекаются периоды назначений (employee_assignments). Исправьте историю назначений и повторите увольнение.',
          code: 'ASSIGNMENT_OVERLAP',
        });
        return;
      }
      console.error('Contractor approveRemoval error:', error);
      Sentry.captureException(error, {
        tags: { route: 'contractor.approveRemoval' },
        extra: { rosterId: req.params.rosterId },
      });
      res.status(500).json({ success: false, error: 'Не удалось одобрить удаление' });
    }
  },

  /**
   * POST /passes/issue — массовый выпуск нумерованных профилей-заглушек в
   * папке организации в Sigur. Карты считываются считывателем по порядку;
   * каждый профиль создаётся заблокированным, сразу с привязкой карты,
   * сроком действия и точками доступа выбранных объектов.
   * Body: { org_department_id, from, to?, object_ids[], access_point_names[],
   *         expires_at?, cards: [{uid, sequence}], notify? }.
   * Клиент может слать пачку чанками (для прогресс-бара); идемпотентно по
   * (org, pass_number). notify=false подавляет уведомление подрядчику
   * (true только на финальном чанке).
   */
  async issuePassBatch(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const body = z.object({
        org_department_id: z.string().uuid(),
        from: z.number().int().positive(),
        to: z.number().int().positive().optional(),
        object_ids: z.array(z.string().uuid()).min(1),
        access_point_names: z.array(z.string().trim().min(1)).min(1),
        expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        cards: z.array(z.object({
          uid: z.string().trim().min(1),
          sequence: z.number().int().nonnegative(),
        })).min(1).max(100),
        notify: z.boolean().optional(),
      }).parse(req.body);

      const orgId = body.org_department_id;

      // Объекты обязательны — проверяем что существуют и активны.
      const objRows = await query<{ id: string }>(
        `SELECT id FROM skud_objects WHERE id = ANY($1::uuid[]) AND is_active = true`,
        [body.object_ids],
      );
      if (objRows.length !== body.object_ids.length) {
        res.status(400).json({ success: false, error: 'Некоторые объекты не найдены или неактивны' });
        return;
      }

      let sigurDepartmentId: number;
      try {
        sigurDepartmentId = await getOrgSigurDepartmentId(orgId);
      } catch (scopeError) {
        if (scopeError instanceof ContractorScopeError) {
          res.status(scopeError.status).json({ success: false, error: scopeError.message });
          return;
        }
        throw scopeError;
      }

      const dryRun = isContractorSigurDryRun();
      const connection = await sigurService.getBackgroundConnectionType();

      // Резолв точек доступа один раз на пачку.
      const resolvedPoints = dryRun
        ? { accessPointIds: [] as number[], unmatchedNames: [] as string[] }
        : await resolveAccessPointNamesToIds(body.access_point_names, connection);
      if (!dryRun && resolvedPoints.accessPointIds.length === 0) {
        res.status(400).json({
          success: false,
          error: `Точки доступа не сопоставлены в Sigur: ${resolvedPoints.unmatchedNames.join(', ')}`,
        });
        return;
      }

      // Срок действия пропуска: дефолт +5 лет, конец дня.
      const expDate = body.expires_at ?? (() => {
        const d = new Date();
        d.setFullYear(d.getFullYear() + 5);
        return d.toISOString().slice(0, 10);
      })();
      const expIso = new Date(`${expDate}T23:59:59`).toISOString();

      const maxSeq = body.cards.reduce((m, c) => Math.max(m, c.sequence), 0);
      const lastNumber = Math.max(body.to ?? 0, body.from + maxSeq);
      const width = Math.max(2, String(lastNumber).length);

      const created: string[] = [];
      const failed: Array<{ pass_number: string; error: string }> = [];
      const warnings: string[] = [];
      if (resolvedPoints.unmatchedNames.length > 0) {
        warnings.push(`точки не сопоставлены: ${resolvedPoints.unmatchedNames.join(', ')}`);
      }

      // Сортировка по sequence — детерминированная нумерация и при чанках.
      const cards = [...body.cards].sort((a, b) => a.sequence - b.sequence);
      for (const card of cards) {
        const num = body.from + card.sequence;
        if (body.to && num > body.to) {
          failed.push({ pass_number: String(num), error: `вне пула (> ${body.to})` });
          continue;
        }
        const passNumber = String(num).padStart(width, '0');
        const cardUid = card.uid.trim();
        try {
          let sigurEmployeeId: number;
          if (dryRun) {
            sigurEmployeeId = -(Date.now() + num);
          } else {
            const profile = await createSigurEmployee({
              name: `Пропуск ${passNumber}`,
              departmentId: sigurDepartmentId,
              description: `FOT-PASS:${orgId}:${passNumber}`,
              blocked: true,
            }, connection);
            sigurEmployeeId = profile.sigurEmployeeId;
            try {
              // Карта обязательна: при отсутствии в Sigur — создаём из UID/W26.
              // Профиль свежий (placeholder-имя) → safe-only без ФИО: не «крадём» карту в пустой слот.
              await assignSigurEmployeeCardBinding(sigurEmployeeId, [cardUid], expIso, connection, true, {
                reassignPolicy: 'safe-only',
              });
            } catch (cardError) {
              const m = cardError instanceof Error ? cardError.message : String(cardError);
              // Провал привязки карты => пропуск бесполезен. В БД не пишем,
              // подчищаем только что созданный Sigur-профиль (best-effort).
              try {
                await sigurService.deleteEmployee(sigurEmployeeId, connection);
              } catch (cleanupError) {
                warnings.push(`${passNumber} очистка профиля: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
              }
              failed.push({ pass_number: passNumber, error: `карта: ${m}` });
              continue;
            }
            try {
              await replaceSigurEmployeeAccessPoints(sigurEmployeeId, resolvedPoints.accessPointIds, connection);
            } catch (apError) {
              const m = apError instanceof Error ? apError.message : String(apError);
              warnings.push(`${passNumber} точки: ${m}`);
            }
          }
          await execute(
            `INSERT INTO contractor_passes
               (org_department_id, pass_number, sigur_employee_id, card_uid,
                object_ids, access_point_names, expires_at, status, created_by)
             VALUES ($1::uuid, $2, $3, $4, $5::uuid[], $6::text[], $7::date, 'assigned', $8::uuid)
             ON CONFLICT (org_department_id, pass_number) DO NOTHING`,
            [orgId, passNumber, sigurEmployeeId, cardUid,
             body.object_ids, body.access_point_names, expDate, req.user.id],
          );
          created.push(passNumber);
        } catch (passError) {
          const msg = passError instanceof Error ? passError.message : String(passError);
          failed.push({ pass_number: passNumber, error: msg });
        }
      }

      // Уведомление подрядчику (notify=true только на финальном чанке).
      if (body.notify !== false && created.length > 0) {
        try {
          const userIds = await getContractorUserIdsForOrg(orgId);
          if (userIds.length > 0) {
            const title = 'Выпущены пропуска';
            const text = `Вам выдано пропусков: ${created.length}. Впишите ФИО в кабинете.`;
            await notificationService.createMany(userIds.map(uid => ({
              userId: uid,
              type: 'contractor_passes_issued',
              title,
              body: text,
              metadata: { org_department_id: orgId, count: created.length },
            })));
            await pushService.sendGenericNotification(userIds, title, text);
          }
        } catch (notifyError) {
          console.error('Contractor issue notify error:', notifyError);
        }
      }

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_PASSES_ISSUED, {
        entityType: 'contractor_org',
        entityId: orgId,
        details: { created: created.length, failed: failed.length, warnings: warnings.length, dryRun },
      });

      res.json({ success: true, data: { created, failed, warnings } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor issuePassBatch error:', error);
      res.status(500).json({ success: false, error: 'Не удалось выпустить пропуска' });
    }
  },

  /** GET /objects — активные объекты СКУД (id, name) для формы выпуска. */
  async listObjects(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const rows = await query<{ id: string; name: string }>(
        `SELECT id, name FROM skud_objects WHERE is_active = true ORDER BY name`,
      );
      res.json({ success: true, data: rows });
    } catch (error) {
      console.error('Contractor listObjects error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить объекты' });
    }
  },

  /** GET /objects/access-points?object_ids=a,b — точки доступа выбранных объектов. */
  async listObjectAccessPoints(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const raw = String(req.query.object_ids ?? '').trim();
      const ids = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
      if (ids.length === 0) {
        res.json({ success: true, data: [] });
        return;
      }
      const rows = await query<{ object_id: string; object_name: string; access_point_name: string }>(
        `SELECT ap.object_id, o.name AS object_name, ap.access_point_name
           FROM skud_object_access_points ap
           JOIN skud_objects o ON o.id = ap.object_id
          WHERE ap.object_id = ANY($1::uuid[])
          ORDER BY o.name, ap.access_point_name`,
        [ids],
      );
      res.json({ success: true, data: rows });
    } catch (error) {
      console.error('Contractor listObjectAccessPoints error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить точки доступа' });
    }
  },

  /** GET /orgs/:orgId/next-pass — следующий свободный номер пропуска организации. */
  async getNextPassNumber(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const orgId = z.string().uuid().parse(req.params.orgId);
      const row = await queryOne<{ max_num: number | null }>(
        `SELECT MAX(pass_number::int) AS max_num
           FROM contractor_passes WHERE org_department_id = $1::uuid`,
        [orgId],
      );
      res.json({ success: true, data: { next: row?.max_num ? row.max_num + 1 : 1 } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor getNextPassNumber error:', error);
      res.status(500).json({ success: false, error: 'Не удалось вычислить номер' });
    }
  },

  /** GET /users — пользователи с ролью «Подрядчик» + их привязка к организации. */
  async listContractorUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOrgWideAccountAccess(req, res, 'view'))) return;
      const role = await getRoleByCode('contractor');
      if (!role) {
        res.json({ success: true, data: [] });
        return;
      }
      const data = await query(
        `SELECT up.id,
                up.full_name,
                coa.org_department_id,
                d.name AS org_name
           FROM user_profiles up
           LEFT JOIN contractor_org_access coa ON coa.user_id = up.id
           LEFT JOIN org_departments d ON d.id = coa.org_department_id
          WHERE up.system_role_id = $1::uuid
          ORDER BY up.full_name ASC NULLS LAST`,
        [role.id],
      );
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listContractorUsers error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить подрядчиков' });
    }
  },

  /** GET /users/:id/org — текущая привязка подрядчика к организации. */
  async getUserOrg(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOrgWideAccountAccess(req, res, 'view'))) return;
      const row = await queryOne<{ org_department_id: string }>(
        'SELECT org_department_id FROM contractor_org_access WHERE user_id = $1::uuid',
        [req.params.id],
      );
      res.json({ success: true, data: { org_department_id: row?.org_department_id ?? null } });
    } catch (error) {
      console.error('Contractor getUserOrg error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить привязку' });
    }
  },

  /** PUT /users/:id/org — замена привязки. Body: { org_department_id: string|null }. */
  async replaceUserOrg(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOrgWideAccountAccess(req, res, 'edit'))) return;
      const { id } = req.params;
      const { org_department_id } = z.object({
        org_department_id: z.string().uuid().nullable(),
      }).parse(req.body);

      const profile = await queryOne<{ id: string; system_role_id: string }>(
        'SELECT id, system_role_id FROM user_profiles WHERE id = $1::uuid',
        [id],
      );
      if (!profile) {
        res.status(404).json({ success: false, error: 'Пользователь не найден' });
        return;
      }
      const allRoles = await getAllRoles();
      const role = allRoles.find(r => r.id === profile.system_role_id);
      if (!role || role.code !== 'contractor') {
        res.status(400).json({
          success: false,
          error: 'Привязка к организации доступна только пользователю с ролью «Подрядчик»',
        });
        return;
      }

      try {
        await withTransaction(async client => {
          await client.query('DELETE FROM contractor_org_access WHERE user_id = $1::uuid', [id]);
          if (org_department_id) {
            await client.query(
              `INSERT INTO contractor_org_access (user_id, org_department_id, created_by)
               VALUES ($1::uuid, $2::uuid, $3::uuid)`,
              [id, org_department_id, req.user.id],
            );
          }
        });
      } catch (writeError) {
        const msg = writeError instanceof Error ? writeError.message : 'Не удалось обновить привязку';
        res.status(400).json({ success: false, error: msg });
        return;
      }

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_ORG_ACCESS_CHANGED, {
        entityType: 'user',
        entityId: id,
        details: { org_department_id },
      });

      res.json({ success: true, data: { org_department_id } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor replaceUserOrg error:', error);
      res.status(500).json({ success: false, error: 'Не удалось обновить привязку' });
    }
  },

  /** GET /sigur-access-points — каталог точек доступа Sigur для модалки одобрения. */
  async listSigurAccessPoints(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const connection = await sigurService.getBackgroundConnectionType();
      const data = await sigurService.getAccessPointOptionsCached(connection);
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listSigurAccessPoints error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить точки доступа Sigur' });
    }
  },

  /** GET /submissions/pending/count — счётчик pending-заявок для бейджа в меню. */
  async getPendingSubmissionsCount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureSubmissionsAccess(req, res, 'view'))) return;
      const row = await queryOne<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM contractor_submissions s
          WHERE s.status IN ('pending', 'partially_applied')
            AND EXISTS (SELECT 1 FROM contractor_passes p
                         WHERE p.submission_id = s.id AND p.approval_status = 'pending')`,
      );
      res.json({ success: true, data: { count: Number(row?.count ?? 0) } });
    } catch (error) {
      console.error('Contractor getPendingSubmissionsCount error:', error);
      res.status(500).json({ success: false, error: 'Не удалось получить счётчик заявок' });
    }
  },

  /**
   * GET /submissions/:id/export — xlsx со списком пропусков заявки.
   * Колонки: «№ пропуска», «ФИО». Нужен для согласования с заказчиком по почте.
   */
  async exportSubmission(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const submissionId = req.params.id;

      const sub = await queryOne<{ id: string; org_name: string; submitted_at: string }>(
        `SELECT s.id, d.name AS org_name, s.submitted_at
           FROM contractor_submissions s
           JOIN org_departments d ON d.id = s.org_department_id
          WHERE s.id = $1::uuid`,
        [submissionId],
      );
      if (!sub) {
        res.status(404).json({ success: false, error: 'Заявка не найдена' });
        return;
      }

      const rows = await query<{ pass_number: string; holder_name: string | null }>(
        `SELECT p.pass_number,
                COALESCE(h.holder_name, p.holder_name) AS holder_name
           FROM contractor_passes p
           LEFT JOIN contractor_pass_holders h
             ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.submission_id = $1::uuid
          ORDER BY p.pass_number::int ASC`,
        [submissionId],
      );

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Заявка');
      ws.columns = [
        { header: '№ пропуска', key: 'pass_number', width: 16 },
        { header: 'ФИО', key: 'holder_name', width: 48 },
      ];
      ws.getRow(1).font = { bold: true };
      for (const r of rows) {
        ws.addRow({ pass_number: r.pass_number, holder_name: r.holder_name ?? '' });
      }

      const buf = Buffer.from(await wb.xlsx.writeBuffer());

      const dateIso = new Date(sub.submitted_at).toISOString().slice(0, 10);
      const safeOrg = sub.org_name.replace(/[\\/:*?"<>|]+/g, '_').trim();
      const fileName = `Заявка_${safeOrg}_${dateIso}.xlsx`;

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(buf);
    } catch (error) {
      console.error('Contractor exportSubmission error:', error);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Не удалось сформировать файл' });
      }
    }
  },

  /** GET /orgs/:orgId/documents — список документов организации подрядчика для модалки заявки. */
  async getOrgDocuments(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgId = z.string().uuid().parse(req.params.orgId);
      const data = await listOrgDocuments(orgId);
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor getOrgDocuments error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить документы' });
    }
  },

  /** GET /documents/:id/download — pre-signed URL (админ имеет доступ ко всем оргам). */
  async getOrgDocumentDownloadUrl(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const docId = z.string().uuid().parse(req.params.id);
      const out = await getOrgDocumentDownloadUrl(docId, null);
      if (!out) {
        res.status(404).json({ success: false, error: 'Документ не найден' });
        return;
      }
      res.json({ success: true, data: out });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректный id' });
        return;
      }
      console.error('Contractor getOrgDocumentDownloadUrl error:', error);
      res.status(500).json({ success: false, error: 'Не удалось получить ссылку' });
    }
  },

  /** GET /submissions/pending — заявки на согласовании. */
  async getPendingSubmissions(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureSubmissionsAccess(req, res, 'view'))) return;
      // Опциональный поиск по ФИО держателя пропуска: ё = е, раскладка, спецсимволы буквально;
      // точных нет ни в одной заявке — с одной ошибкой.
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const fio = q ? buildFioSearch(q) : null;
      const loadSubmissions = (mode: FioSearchMode) => {
        const params: unknown[] = [];
        const holderSql = fio ? `AND ${fioConditionSql('holder2', params, fio, mode)}` : '';
        return query(
        `SELECT s.id,
                s.org_department_id,
                d.name AS org_name,
                s.status,
                s.submitted_at,
                s.apply_error,
                COUNT(p.*)                                              AS passes,
                COUNT(p.*) FILTER (WHERE p.status = 'applied')           AS applied,
                COUNT(p.*) FILTER (WHERE p.approval_status = 'pending')  AS pending
           FROM contractor_submissions s
           JOIN org_departments d ON d.id = s.org_department_id
           LEFT JOIN contractor_passes p ON p.submission_id = s.id
          WHERE s.status IN ('pending', 'partially_applied')
            AND EXISTS (
              SELECT 1 FROM contractor_passes p2
              LEFT JOIN contractor_pass_holders h2 ON h2.pass_id = p2.id AND h2.valid_until IS NULL
               WHERE p2.submission_id = s.id
                 AND p2.approval_status = 'pending'
                 ${holderSql})
          GROUP BY s.id, d.name
          ORDER BY s.submitted_at ASC`,
        params,
        );
      };
      const data = fio ? await withFioFallback(fio, loadSubmissions) : await loadSubmissions('exact');
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor getPendingSubmissions error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить заявки' });
    }
  },

  /** GET /submissions/:id — детали заявки (пропуска с вписанным ФИО и поштучным статусом). */
  async getSubmissionDetail(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureSubmissionsAccess(req, res, 'view'))) return;
      // Причину внесения видит только тот, у кого есть доступ к реестру ЧС.
      const canSeeBlacklistReason = await resolveEffectivePageAccess(req, '/admin/users', 'view');
      const rows = await query(
        `SELECT p.id,
                p.pass_number,
                COALESCE(h.holder_name, p.holder_name) AS holder_name,
                p.card_uid,
                p.status AS pass_status,
                p.approval_status,
                p.is_active,
                p.induction_passed,
                p.access_point_names,
                p.passport_series_number,
                to_char(p.passport_issue_date, 'YYYY-MM-DD') AS passport_issue_date,
                to_char(p.birth_date, 'YYYY-MM-DD') AS birth_date,
                p.citizenship,
                p.patent_number,
                to_char(p.patent_issue_date, 'YYYY-MM-DD') AS patent_issue_date,
                p.patent_blank_number,
                p.has_residence_permit,
                p.residence_permit_number,
                p.snils,
                p.inn,
                p.kig,
                p.position,
                -- Чёрный список (273). Причину и автора отдаём ТОЛЬКО тому, у кого
                -- есть доступ к самому реестру: вкладка заявок открыта и узкой роли
                -- ОТиТБ по техническому ключу. Остальным — лишь факт и сила совпадения.
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                           'strength', CASE WHEN b.passport_norm IS NOT NULL
                                                 AND b.passport_norm = ${normalizeDocSql('p.passport_series_number')}
                                            THEN 'strong'
                                            WHEN b.birth_date IS NOT NULL AND b.birth_date = p.birth_date
                                            THEN 'strong'
                                            ELSE 'weak' END,
                           'full_name', CASE WHEN $2::boolean THEN b.full_name ELSE NULL END,
                           'reason', CASE WHEN $2::boolean THEN b.reason ELSE NULL END,
                           'created_by_name', CASE WHEN $2::boolean THEN b.created_by_name ELSE NULL END)
                         ORDER BY b.created_at DESC)
                    FROM public.person_blacklist b
                   WHERE b.removed_at IS NULL
                     AND (
                          (b.passport_norm IS NOT NULL
                           AND b.passport_norm = ${normalizeDocSql('p.passport_series_number')})
                       OR (b.full_name_norm = public.norm_person_name(COALESCE(h.holder_name, p.holder_name)))
                     )
                ), '[]'::jsonb) AS blacklist_hits,
                -- Список патентных гражданств продублирован из CITIZENSHIP_PATENT_SET
                -- (contractor-docs.service) — держать в синхроне. Патент ИЛИ ВНЖ(номер).
                (p.passport_series_number IS NOT NULL AND p.passport_issue_date IS NOT NULL
                   AND p.birth_date IS NOT NULL AND p.citizenship IS NOT NULL
                   AND (upper(trim(p.citizenship)) NOT IN
                          ('УЗБЕКИСТАН','ТАДЖИКИСТАН','УКРАИНА','АЗЕРБАЙДЖАН','МОЛДОВА','ТУРКМЕНИСТАН')
                        OR (p.has_residence_permit AND btrim(coalesce(p.residence_permit_number,'')) <> '')
                        OR (NOT p.has_residence_permit
                            AND btrim(coalesce(p.patent_number,'')) <> ''
                            AND p.patent_issue_date IS NOT NULL
                            AND btrim(coalesce(p.patent_blank_number,'')) <> '')))
                  AS documents_complete,
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                           'holder_name', COALESCE(hq.holder_name, q.holder_name),
                           'pass_number', q.pass_number) ORDER BY q.pass_number)
                    FROM contractor_passes q
                    LEFT JOIN contractor_pass_holders hq
                      ON hq.pass_id = q.id AND hq.valid_until IS NULL
                   WHERE q.org_department_id = p.org_department_id
                     AND q.status <> 'revoked' AND q.id <> p.id
                     AND ${normalizeDocSql('p.patent_number')} IS NOT NULL
                     AND ${normalizeDocSql('q.patent_number')} = ${normalizeDocSql('p.patent_number')}
                ), '[]'::jsonb) AS dup_patent,
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object(
                           'holder_name', COALESCE(hq.holder_name, q.holder_name),
                           'pass_number', q.pass_number) ORDER BY q.pass_number)
                    FROM contractor_passes q
                    LEFT JOIN contractor_pass_holders hq
                      ON hq.pass_id = q.id AND hq.valid_until IS NULL
                   WHERE q.org_department_id = p.org_department_id
                     AND q.status <> 'revoked' AND q.id <> p.id
                     AND ${normalizeDocSql('p.passport_series_number')} IS NOT NULL
                     AND ${normalizeDocSql('q.passport_series_number')} = ${normalizeDocSql('p.passport_series_number')}
                ), '[]'::jsonb) AS dup_passport,
                COALESCE(
                  (SELECT string_agg(o.name, ', ' ORDER BY o.name)
                     FROM skud_objects o WHERE o.id = ANY(p.object_ids)),
                  '') AS object_label
           FROM contractor_passes p
           LEFT JOIN contractor_pass_holders h
             ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.submission_id = $1::uuid
          ORDER BY p.pass_number ASC`,
        [req.params.id, canSeeBlacklistReason],
      );
      // СНИЛС/ИНН/КиГ — только полному доступу к разделу («Отдел безопасности», админы).
      // Узкой роли «Заявки на согласование» (ОТиТБ) ключи не отдаём вовсе: окно
      // «Документы» тогда не рисует этот блок, а не показывает его пустым.
      const canSeeExtraIds = await hasContractorPageGrant(req, 'view', [CONTRACTOR_SECTION_PAGE_KEY]);
      const data = canSeeExtraIds ? rows : (rows as Array<Record<string, unknown>>).map(r => {
        const copy = { ...r };
        for (const f of EXTRA_ID_FIELDS) delete copy[f];
        return copy;
      });
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor getSubmissionDetail error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить детали заявки' });
    }
  },

  /**
   * PATCH /submissions/passes/:passId/induction — отметка вводного инструктажа держателя.
   * Единственное write-действие роли ОТиТБ. Меняем только у pending-пропусков.
   */
  async setPassInduction(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureSubmissionsAccess(req, res, 'edit'))) return;
      const passId = z.string().uuid().parse(req.params.passId);
      const { passed } = z.object({ passed: z.boolean() }).parse(req.body);

      // Текущее состояние — для аудита и понимания реального изменения.
      const prev = await queryOne<{ induction_passed: boolean; pass_number: string; holder_name: string | null; submission_id: string | null }>(
        `SELECT p.induction_passed, p.pass_number, p.submission_id,
                COALESCE(h.holder_name, p.holder_name) AS holder_name
           FROM contractor_passes p
           LEFT JOIN contractor_pass_holders h ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.id = $1::uuid`,
        [passId],
      );

      // Отмечать инструктаж можно только пока пропуск на согласовании.
      const updated = await queryOne<{ id: string }>(
        `UPDATE contractor_passes
            SET induction_passed = $1,
                induction_passed_at = CASE WHEN $1 THEN now() ELSE NULL END,
                induction_passed_by = CASE WHEN $1 THEN $2::uuid ELSE NULL END
          WHERE id = $3::uuid AND approval_status = 'pending'
          RETURNING id`,
        [passed, req.user.id, passId],
      );
      if (!updated) {
        res.status(409).json({ success: false, error: 'Пропуск уже обработан или не найден' });
        return;
      }

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_INDUCTION_CHANGED, {
        entityType: 'contractor_pass',
        entityId: passId,
        details: {
          passed,
          previousPassed: prev?.induction_passed ?? null,
          passNumber: prev?.pass_number ?? null,
          holderName: prev?.holder_name ?? null,
        },
      });

      // Realtime: другие открытые пользователи (админ) увидят смену статуса сразу.
      // Payload минимальный, без ПДн. Эмитим только при наличии submission_id.
      if (prev?.submission_id) {
        emitDomainChange({
          event: 'contractor_induction:changed',
          broadcast: true,
          payload: { entityId: passId, submissionId: String(prev.submission_id), passed },
        });
      }

      res.json({ success: true, data: { induction_passed: passed } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректные данные' });
        return;
      }
      console.error('Contractor setPassInduction error:', error);
      res.status(500).json({ success: false, error: 'Не удалось сохранить инструктаж' });
    }
  },

  /** GET /induction/catalog — виды обучения по ОТ для подрядчиков (без программы А). */
  async otTrainingCatalog(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'view'))) return;
      res.json({ success: true, data: otTrainingsFor('contractor') });
    } catch (error) {
      console.error('Contractor otTrainingCatalog error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить виды обучения' });
    }
  },

  /**
   * GET /induction/orgs — все подрядные организации + счётчики реестра ОТиТБ:
   * сколько заведено и сколько требуют внимания (нет обучения либо просрочено).
   */
  async listInductionOrgs(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'view'))) return;
      const orgs = await getContractorOrgs();
      const counts = await countInductionByOrg(orgs.map(o => o.id), moscowTodayIso());
      const data = orgs.map(o => {
        const c = counts.get(o.id);
        return {
          ...o,
          inducted_count: c?.total ?? 0,
          alert_count: c?.alert ?? 0,
          warning_count: c?.warning ?? 0,
        };
      });
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listInductionOrgs error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить организации' });
    }
  },

  /** GET /induction?org_department_id= — реестр сотрудников организации с обучением. */
  async listInductedPersons(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'view'))) return;
      const orgId = z.string().uuid().parse(req.query.org_department_id);
      const data = await listInductedByOrg(orgId, moscowTodayIso());
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректные данные' });
        return;
      }
      console.error('Contractor listInductedPersons error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить список' });
    }
  },

  /**
   * POST /induction — добавить сотрудника в реестр вместе с датами обучения.
   * Body: { org_department_id, full_name, trainings?, inducted_on? }. Даты — строки
   * YYYY-MM-DD (.date() отсекает 2026-99-99). Поле inducted_on оставлено для старого
   * фронта и трактуется как вводный инструктаж.
   */
  async addInductedPerson(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'edit'))) return;
      const body = createInductedSchema.parse(req.body);

      // Организация должна быть подрядной (источник истины — getContractorOrgs).
      const orgs = await getContractorOrgs();
      if (!orgs.some(o => o.id === body.org_department_id)) {
        res.status(404).json({ success: false, error: 'Подрядная организация не найдена' });
        return;
      }

      const trainings = mergeLegacyIntroductory(body.trainings, body.inducted_on);
      const futureError = validateNotFuture(trainings);
      if (futureError) {
        res.status(400).json({ success: false, error: futureError });
        return;
      }

      const { id, diff } = await createInductedPerson({
        orgDepartmentId: body.org_department_id,
        fullName: body.full_name,
        trainings,
        userId: req.user.id,
      });

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_OT_TRAINING_CHANGED, {
        entityType: 'contractor_inducted_person',
        entityId: id,
        details: { created: true, org_department_id: body.org_department_id, changed: diff },
      });
      emitInductionChanged(body.org_department_id);

      const [person] = (await listInductedByOrg(body.org_department_id, moscowTodayIso()))
        .filter(p => p.id === id);
      res.json({ success: true, data: person ?? { id, full_name: body.full_name } });
    } catch (error) {
      const handled = handleInductionError(error, res, 'Не удалось добавить сотрудника');
      if (!handled) {
        console.error('Contractor addInductedPerson error:', error);
        res.status(500).json({ success: false, error: 'Не удалось добавить сотрудника' });
      }
    }
  },

  /**
   * PATCH /induction/:id — правка ФИО и дат обучения. Партиал: приходят только
   * изменённые ключи, expected_updated_at отсекает сохранение поверх чужой правки.
   */
  async updateInductedPersonHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'edit'))) return;
      const id = z.string().uuid().parse(req.params.id);
      const body = updateInductedSchema.parse(req.body);

      const trainings = body.trainings as OtTrainingsPatch | undefined;
      if (trainings) {
        const futureError = validateNotFuture(trainings);
        if (futureError) {
          res.status(400).json({ success: false, error: futureError });
          return;
        }
      }

      const orgs = await getContractorOrgs();
      const result = await updateInductedPerson({
        id,
        orgIds: orgs.map(o => o.id),
        fullName: body.full_name,
        trainings,
        expectedUpdatedAt: body.expected_updated_at,
        userId: req.user.id,
      });

      if (result.status === 'not_found') {
        res.status(404).json({ success: false, error: 'Запись не найдена' });
        return;
      }
      if (result.status === 'conflict') {
        res.status(409).json({
          success: false,
          error: 'Запись изменена другим пользователем — обновите страницу',
        });
        return;
      }

      if (Object.keys(result.diff).length > 0 || result.nameFrom !== null) {
        await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_OT_TRAINING_CHANGED, {
          entityType: 'contractor_inducted_person',
          entityId: id,
          details: {
            changed: result.diff,
            ...(result.nameFrom !== null
              ? { full_name: { from: result.nameFrom, to: body.full_name } }
              : {}),
          },
        });
      }

      const person = (await listAllInducted(orgs.map(o => o.id), moscowTodayIso()))
        .find(p => p.id === id);
      if (person) emitInductionChanged(person.org_department_id);
      res.json({ success: true, data: person ?? null });
    } catch (error) {
      const handled = handleInductionError(error, res, 'Не удалось сохранить обучение');
      if (!handled) {
        console.error('Contractor updateInductedPerson error:', error);
        res.status(500).json({ success: false, error: 'Не удалось сохранить обучение' });
      }
    }
  },

  /**
   * DELETE /induction/:id — архивирование записи реестра. Физического удаления нет:
   * каскад унёс бы всю историю обучения по ОТ, а она нужна как доказательная база.
   */
  async deleteInductedPerson(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'edit'))) return;
      const id = z.string().uuid().parse(req.params.id);

      // Граница scope: архивируем только записи подрядных организаций.
      const orgs = await getContractorOrgs();
      const snapshot = await archiveInductedPerson(id, orgs.map(o => o.id), req.user.id);
      if (!snapshot) {
        res.status(404).json({ success: false, error: 'Запись не найдена' });
        return;
      }

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_OT_PERSON_ARCHIVED, {
        entityType: 'contractor_inducted_person',
        entityId: id,
        details: { ...snapshot },
      });
      emitInductionChanged(snapshot.org_department_id);

      res.json({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректные данные' });
        return;
      }
      console.error('Contractor deleteInductedPerson error:', error);
      res.status(500).json({ success: false, error: 'Не удалось удалить запись' });
    }
  },

  /**
   * GET /induction/all — плоский список реестра по всем подрядным организациям
   * (для режима «показать всех» на вкладке ОТиТБ).
   */
  async listAllInducted(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureOtitbAccess(req, res, 'view'))) return;
      const orgs = await getContractorOrgs();
      const data = await listAllInducted(orgs.map(o => o.id), moscowTodayIso());
      res.json({ success: true, data });
    } catch (error) {
      console.error('Contractor listAllInducted error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить список' });
    }
  },

  /**
   * POST /submissions/:id/approve — применение к Sigur.
   * Sigur не транзакционен с PG: применяем по одному, каждый успех сразу
   * коммитим в PG, повторный апрув идемпотентно дозавершает остаток.
   */
  async approveSubmission(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const submissionId = req.params.id;
      const sub = await queryOne<{ id: string; status: string }>(
        'SELECT id, status FROM contractor_submissions WHERE id = $1::uuid',
        [submissionId],
      );
      if (!sub) {
        res.status(404).json({ success: false, error: 'Заявка не найдена' });
        return;
      }
      if (sub.status !== 'pending' && sub.status !== 'partially_applied') {
        res.status(409).json({ success: false, error: 'Заявка уже обработана' });
        return;
      }

      // Enforcement: без пройденного вводного инструктажа пропуск не открываем.
      // Проверяем ДО любых изменений (Шаг 1 — удаления) — либо открываем все, либо
      // явная ошибка 422 со списком, без частичного применения.
      const notInducted = await query<{ pass_number: string; holder_name: string | null }>(
        `SELECT p.pass_number, COALESCE(h.holder_name, p.holder_name) AS holder_name
           FROM contractor_passes p
           LEFT JOIN contractor_pass_holders h ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.submission_id = $1::uuid
            AND p.status IN ('submitted', 'blocked') AND p.holder_name IS NOT NULL
            AND p.induction_passed = false`,
        [submissionId],
      );
      if (notInducted.length > 0) {
        res.status(422).json({
          success: false,
          error: 'Не пройден вводный инструктаж',
          data: { without_induction: notInducted },
        });
        return;
      }

      const dryRun = isContractorSigurDryRun();
      const connection = await sigurService.getBackgroundConnectionType();
      const failures: string[] = [];
      const warnings: string[] = [];
      let applied = 0;

      // Шаг 1. Удаления.
      const toRemove = await query<{ id: string; sigur_employee_id: number }>(
        `SELECT id, sigur_employee_id FROM contractor_roster
          WHERE submission_id = $1::uuid AND state = 'pending_remove'
            AND sigur_employee_id IS NOT NULL`,
        [submissionId],
      );
      for (const row of toRemove) {
        try {
          // Профиль невыданного пропуска — контейнер, а не человек: не удаляем и не отзываем.
          const unissued = await findUnissuedPassByProfile(Number(row.sigur_employee_id));
          if (unissued) {
            await execute(
              `UPDATE contractor_roster SET state = 'removed', updated_at = now() WHERE id = $1::uuid`,
              [row.id],
            );
            console.log(
              `[contractor-approve] roster ${row.id}: профиль ${row.sigur_employee_id} — пропуск ${unissued.pass_number}, не удаляется`,
            );
            applied += 1;
            continue;
          }
          if (!dryRun) {
            try {
              await deleteSigurEmployee(row.sigur_employee_id, connection);
            } catch (delError) {
              const m = delError instanceof Error ? delError.message : String(delError);
              if (!/not found|не найден|404/i.test(m)) throw delError;
            }
          }
          await withTransaction(async client => {
            await client.query(
              `UPDATE contractor_roster SET state = 'removed', updated_at = now() WHERE id = $1::uuid`,
              [row.id],
            );
            // Профиль в Sigur удалён — связанный пропуск (нумерованный профиль)
            // больше не существует: помечаем revoked для консистентности.
            await client.query(
              `UPDATE contractor_passes SET status = 'revoked', updated_at = now()
                WHERE sigur_employee_id = $1 AND status <> 'revoked'`,
              [row.sigur_employee_id],
            );
          });
          applied += 1;
        } catch (e) {
          failures.push(`delete ${row.sigur_employee_id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      // Шаг 2. Переименование нумерованных профилей → ФИО (вписано подрядчиком).
      // Точки доступа уже привязаны при выпуске; здесь — идемпотентный ре-бинд
      // из access_point_names как страховка. Берём пропуска со status='submitted'
      // или 'blocked' (после change-holder) с заполненным ФИО.
      const toRename = await query<{
        pass_id: string; pass_status: string; pass_sigur_id: number | null;
        holder_name: string; access_point_names: string[] | null; card_uid: string | null;
        pass_number: string; org_department_id: string | null;
      }>(
        `SELECT p.id AS pass_id, p.status AS pass_status,
                p.sigur_employee_id AS pass_sigur_id,
                p.holder_name, p.access_point_names, p.card_uid,
                p.pass_number, p.org_department_id
           FROM contractor_passes p
          WHERE p.submission_id = $1::uuid
            AND p.status IN ('submitted', 'blocked')
            AND p.holder_name IS NOT NULL`,
        [submissionId],
      );
      for (const row of toRename) {
        if (row.pass_status === 'applied') continue; // идемпотентность
        if (row.pass_sigur_id == null) {
          failures.push(`pass ${row.pass_id}: профиль не создан в Sigur`);
          continue;
        }
        // Актуальный профиль пропуска: удалённый в Sigur пересоздаётся (новый id).
        let passSigurId = Number(row.pass_sigur_id);
        try {
          if (!dryRun) {
            // Карта обязана быть привязана: иначе пропуск нельзя активировать.
            if (!row.card_uid) {
              throw new Error('нет UID карты');
            }
            // Профиль мог быть удалён или «уволен» в Sigur — привести в порядок до карты.
            const profile = await ensurePassProfileReady(
              {
                id: row.pass_id,
                passNumber: row.pass_number,
                sigurEmployeeId: passSigurId,
                orgDepartmentId: row.org_department_id,
              },
              req.user.id,
              connection,
            );
            passSigurId = profile.sigurEmployeeId;
            await assignSigurEmployeeCardBinding(passSigurId, [row.card_uid], undefined, connection, true, {
              expectedHolderName: row.holder_name ?? undefined,
              reassignPolicy: 'safe-only',
            });

            // Разблокировка — только под локом профиля и с проверкой ЧС внутри него:
            // иначе одобрение сняло бы блокировку только что внесённого человека.
            await withSigurProfileGuard(passSigurId, () => updateSigurEmployee(
              passSigurId,
              { name: row.holder_name ?? undefined, blocked: false },
              connection,
            ));
            const names = row.access_point_names ?? [];
            if (names.length > 0) {
              const resolved = await resolveAccessPointNamesToIds(names, connection);
              if (resolved.accessPointIds.length > 0) {
                await replaceSigurEmployeeAccessPoints(
                  passSigurId,
                  resolved.accessPointIds,
                  connection,
                );
              }
              if (resolved.unmatchedNames.length > 0) {
                warnings.push(
                  `pass ${row.pass_id}: точки не сопоставлены в Sigur: ${resolved.unmatchedNames.join(', ')}`,
                );
              }
            }
          }
          await withTransaction(async client => {
            await client.query(
              `UPDATE contractor_passes
                  SET status = 'applied',
                      approval_status = 'approved',
                      is_active = true,
                      updated_at = now()
                WHERE id = $1::uuid`,
              [row.pass_id],
            );
            await client.query(
              `UPDATE contractor_pass_holders
                  SET approved_by = $1::uuid, approved_at = now()
                WHERE pass_id = $2::uuid AND valid_until IS NULL AND approved_at IS NULL`,
              [req.user.id, row.pass_id],
            );
            // Одобрение снимает блокировку профиля: без этой записи после следующего отзыва
            // карточка SIGUR показала бы причину старой блокировки прежнего держателя.
            if (!dryRun) {
              await auditService.logWithClient(client, {
                user_id: req.user.id,
                action: 'UPDATE_EMPLOYEE',
                entity_type: 'sigur_employee',
                entity_id: String(passSigurId),
                details: { action: 'unblock', source: 'contractor_approve', pass_id: row.pass_id },
              });
            }
            await client.query(
              `INSERT INTO contractor_submission_decisions
                 (submission_id, pass_id, decision, decided_by, access_point_names)
               VALUES ($1::uuid, $2::uuid, 'approved', $3::uuid, $4::text[])
               ON CONFLICT DO NOTHING`,
              [submissionId, row.pass_id, req.user.id, row.access_point_names],
            );
          });
          applied += 1;
        } catch (e) {
          failures.push(`pass ${row.pass_id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      // warnings (несопоставленные точки) — не блокируют применение.
      const finalStatus = failures.length === 0 ? 'approved' : 'partially_applied';
      const applyError = [...failures, ...warnings];
      await execute(
        `UPDATE contractor_submissions
            SET status = $1, reviewed_by = $2::uuid, reviewed_at = now(),
                apply_error = $3
          WHERE id = $4::uuid`,
        [finalStatus, req.user.id, applyError.length ? applyError.join('; ') : null, submissionId],
      );

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_SUBMISSION_APPROVED, {
        entityType: 'contractor_submission',
        entityId: submissionId,
        details: { status: finalStatus, applied, failed: failures.length, warnings: warnings.length, dryRun },
      });

      res.json({
        success: true,
        data: { status: finalStatus, applied, failed: failures.length, errors: failures, warnings },
      });
    } catch (error) {
      console.error('Contractor approveSubmission error:', error);
      res.status(500).json({ success: false, error: 'Не удалось согласовать заявку' });
    }
  },

  /**
   * GET /passes/sent?org_department_id=? — пропуска, отправленные подрядчику и
   * ещё не одобренные (assigned/submitted/blocked). Если org_department_id не
   * передан — все подрядчики, сгруппировано на фронте.
   */
  async listSentPasses(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgFilter = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id : null;

      const rows = await query(
        `SELECT p.id,
                p.pass_number,
                p.status,
                p.approval_status,
                p.is_active,
                p.sigur_employee_id,
                p.card_uid,
                COALESCE(h.holder_name, p.holder_name) AS holder_name,
                p.org_department_id,
                d.name AS org_name,
                p.submission_id,
                p.created_at,
                p.updated_at
           FROM contractor_passes p
           JOIN org_departments d ON d.id = p.org_department_id
           LEFT JOIN contractor_pass_holders h
             ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.status IN ('assigned', 'submitted', 'blocked')
            ${orgFilter ? 'AND p.org_department_id = $1::uuid' : ''}
          ORDER BY d.name ASC, p.pass_number::int ASC`,
        orgFilter ? [orgFilter] : [],
      );
      res.json({ success: true, data: rows });
    } catch (error) {
      console.error('Contractor listSentPasses error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить отправленные пропуска' });
    }
  },

  /**
   * GET /passes/monitor?org_department_id=?  — все пропуска подрядчика, либо
   * GET /passes/monitor?q=?                  — глобальный поиск по номеру/ФИО
   * по всем подрядчикам (revoked исключаются). Нужен либо org_department_id,
   * либо непустой q.
   */
  async monitorPasses(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;

      const orgIdRaw = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';


      let rows;
      if (q) {
        // Ищем и по ФИО из кадров: пропуск с опечаткой находится по верному имени. Номер пропуска — как раньше
        // (ILIKE); ФИО держателя и из кадров — ё = е, раскладка, а если точного нет нигде — с одной ошибкой.
        const fio = buildFioSearch(q);
        const searchPasses = (mode: FioSearchMode) => {
          const params: unknown[] = [`%${escapeLike(q)}%`];
          const holderSql = fio ? fioConditionSql('holder', params, fio, mode) : 'FALSE';
          const employeeSql = fio ? fioConditionSql('e', params, fio, mode) : 'FALSE';
          return query(
            `${MONITOR_BASE_SELECT}
              WHERE p.status <> 'revoked'
                AND (p.pass_number ILIKE $1
                     OR ${holderSql}
                     OR (p.approval_status = 'approved' AND ${employeeSql}))
              ORDER BY p.pass_number::int ASC
              LIMIT 100`,
            params,
          );
        };
        rows = fio ? await withFioFallback(fio, searchPasses) : await searchPasses('exact');
      } else {
        const orgId = z.string().uuid().parse(orgIdRaw);
        rows = await query(
          `${MONITOR_BASE_SELECT}
            WHERE p.org_department_id = $1::uuid AND p.status <> 'revoked'
            ORDER BY p.pass_number::int ASC`,
          [orgId],
        );
      }
      const data = (rows as Array<Record<string, unknown>>).map(r => ({ ...r, w26: decodeW26(r.card_uid) }));
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Не указана организация или строка поиска' });
        return;
      }
      console.error('Contractor monitorPasses error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить мониторинг' });
    }
  },

  /**
   * GET /passes/monitor/export?org_department_id= — xlsx с документами держателей пропусков
   * подрядчика, листы «Документы» и «Биометрия»: те же строки, что в «Мониторинге» (кроме отозванных), но только с ФИО —
   * пустые слоты не выгружаются. Каждая выгрузка — в аудит (подрядчик, число строк, без
   * значений документов). Ответ не кэшируется: в файле персональные данные.
   */
  async exportMonitorDocuments(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgRaw = typeof req.query.org_department_id === 'string' ? req.query.org_department_id.trim() : '';
      const orgId = z.string().uuid().parse(orgRaw);

      // Только действующий прямой подрядчик; имя файла — из него, а не из строк выгрузки.
      const org = (await getContractorOrgs()).find(o => o.id === orgId);
      if (!org) {
        res.status(404).json({ success: false, error: 'Подрядчик не найден' });
        return;
      }

      const rows = await query<Record<string, unknown>>(
        `${MONITOR_BASE_SELECT}
          WHERE p.org_department_id = $1::uuid
            AND p.status <> 'revoked'
            AND btrim(COALESCE(h.holder_name, p.holder_name, '')) <> ''
          ORDER BY p.pass_number::int ASC`,
        [orgId],
      );
      if (rows.length === 0) {
        res.status(404).json({ success: false, error: 'У подрядчика нет пропусков с ФИО' });
        return;
      }

      const data = rows.map(r => ({ ...r, w26: decodeW26(r.card_uid) })) as unknown as IContractorDocsExportRow[];
      const buf = Buffer.from(await buildContractorDocsWorkbook(data, org.name).xlsx.writeBuffer());

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_DOCUMENTS_EXPORTED, {
        entityType: 'org_department',
        entityId: orgId,
        details: { org_name: org.name, rows: rows.length },
      });

      const safeOrg = org.name.replace(/[\\/:*?"<>|]+/g, '_').trim();
      const fileName = `Документы_${safeOrg}_${moscowTodayIso()}.xlsx`;
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(buf);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Не указан подрядчик' });
        return;
      }
      console.error('Contractor exportMonitorDocuments error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.exportMonitorDocuments' } });
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Не удалось сформировать файл' });
      }
    }
  },

  /**
   * GET /passes/stats?date_from=&date_to= — статистика пропусков по всем подрядчикам.
   * Возвращает по строке на организацию: выдано новых / активные / не ходят > IDLE_PASS_DAYS дн. /
   * всего старых / используются старые. Период фильтрует только «выдано новых» (по дате одобрения).
   * Фильтрацию по конкретному подрядчику делает фронт.
   */
  async passStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const { dateFrom, dateTo } = parseStatsPeriod(req.query);
      const orgs = await getContractorOrgs();
      if (orgs.length === 0) {
        res.json({ success: true, data: [] });
        return;
      }
      const ids = orgs.map(o => o.id);
      const stats = await fetchContractorPassStats(ids, dateFrom, dateTo);
      const idle = await countIdlePassesByOrg(ids, moscowTodayIso());
      const byId = new Map(stats.map(s => [s.org_department_id, s]));
      const idleById = new Map(idle.map(i => [i.org_department_id, i.idle_new]));
      const data = orgs.map(o => {
        const s = byId.get(o.id);
        return {
          org_department_id: o.id,
          org_name: o.name,
          issued_new: s?.issued_new ?? 0,
          active_new: s?.active_new ?? 0,
          idle_new: idleById.get(o.id) ?? 0,
          old_total: s?.old_total ?? 0,
          old_used: s?.old_used ?? 0,
        };
      });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StatsPeriodValidationError) {
        res.status(400).json({ success: false, error: 'Некорректный период' });
        return;
      }
      console.error('Contractor passStats error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить статистику пропусков' });
    }
  },

  /**
   * GET /passes/stats/details?org_department_id=&date_from=&date_to= — список выданных
   * пропусков подрядчика: ФИО текущего одобренного держателя, № пропуска ФОТ, W26-код
   * карты Sigur, дата выдачи (= дата одобрения заявки, МСК).
   */
  async passStatsDetails(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgRaw = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id.trim() : '';
      const orgId = z.string().uuid().parse(orgRaw);
      const { dateFrom, dateTo } = parseStatsPeriod(req.query);
      const rows = await fetchContractorPassDetails([orgId], dateFrom, dateTo);
      const data = rows.map(r => ({
        pass_id: r.pass_id,
        pass_number: r.pass_number,
        holder_name: r.holder_name,
        w26: decodeW26(r.card_uid),
        issued_on: r.issued_on,
      }));
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StatsPeriodValidationError) {
        res.status(400).json({ success: false, error: 'Некорректный период' });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor passStatsDetails error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить список пропусков' });
    }
  },

  /**
   * GET /passes/stats/idle?org_department_id= — пропуска подрядчика без проходов СКУД больше
   * IDLE_PASS_DAYS дней, включая заблокированные: № пропуска, ФИО, последний проход и его точка,
   * дней без проходов, отметка блокировки.
   * Период не принимается: как и «Активные», это состояние «на сейчас».
   */
  async passStatsIdle(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgRaw = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id.trim() : '';
      const orgId = z.string().uuid().parse(orgRaw);
      const rows = await fetchIdleContractorPasses([orgId], moscowTodayIso());
      const data = rows.map(r => ({
        pass_id: r.pass_id,
        pass_number: r.pass_number,
        holder_name: r.holder_name,
        last_event_date: r.last_event_date,
        last_access_point: r.last_access_point,
        days_idle: r.days_idle,
        idle_blocked_on: r.idle_blocked_on,
        blocked_manually: r.blocked_manually,
      }));
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor passStatsIdle error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить список пропусков' });
    }
  },

  /**
   * GET /passes/stats/access-points?org_department_id= — разбивка активных пропусков
   * по точкам доступа: с org — по одному подрядчику, без него — по всем.
   * Период не принимается: как и «Активные» в сводке, это состояние «на сейчас».
   */
  async passAccessPointStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const orgRaw = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id.trim() : '';
      const orgFilter = orgRaw ? z.string().uuid().parse(orgRaw) : null;
      const ids = orgFilter ? [orgFilter] : (await getContractorOrgs()).map(o => o.id);
      const data = await fetchContractorPassAccessPointStats(ids);
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor passAccessPointStats error:', error);
      res.status(500).json({
        success: false,
        error: 'Не удалось загрузить статистику по точкам доступа',
      });
    }
  },

  /**
   * GET /passes/stats/export?org_department_id=&date_from=&date_to= — xlsx со статистикой
   * пропусков. Без org — все подрядчики (только непустые строки), с ним — один.
   * Один лист: сводка, детализация выданных, не ходящие. Период — как в /passes/stats.
   */
  async exportPassStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;

      const orgRaw = typeof req.query.org_department_id === 'string'
        ? req.query.org_department_id.trim() : '';
      const orgFilter = orgRaw ? z.string().uuid().parse(orgRaw) : null;
      const { dateFrom, dateTo } = parseStatsPeriod(req.query);

      const orgs = await getContractorOrgs();
      const nameById = new Map(orgs.map(o => [o.id, o.name]));
      const ids = orgFilter ? [orgFilter] : orgs.map(o => o.id);
      const stats = await fetchContractorPassStats(ids, dateFrom, dateTo);
      const accessPoints = await fetchContractorPassAccessPointStats(ids);
      const pointsByOrg = new Map(accessPoints.map(a => [a.org_department_id, a.points]));
      const details = await fetchContractorPassDetails(ids, dateFrom, dateTo);
      // Не ходящие — «на сейчас», период на них не влияет; счётчик сводки — из этого же списка.
      const idle = await fetchIdleContractorPasses(ids, moscowTodayIso());
      const idleByOrg = new Map<string, number>();
      for (const i of idle) idleByOrg.set(i.org_department_id, (idleByOrg.get(i.org_department_id) ?? 0) + 1);

      const rows = stats
        .map(s => ({
          ...s,
          idle_new: idleByOrg.get(s.org_department_id) ?? 0,
          org_name: nameById.get(s.org_department_id) ?? '—',
        }))
        // в режиме «все подрядчики» показываем только тех, у кого есть хоть какие-то пропуска
        .filter(s => (orgFilter ? true : s.issued_new > 0 || s.active_new > 0 || s.old_total > 0))
        .sort((a, b) => a.org_name.localeCompare(b.org_name, 'ru'));

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Статистика');
      // Ширины общие со списками ниже (B — «Выдано новых» и ФИО, E — «Всего старых» и точка прохода).
      ws.columns = [
        { header: 'Подрядчик', key: 'org_name', width: 40 },
        { header: 'Выдано новых', key: 'issued_new', width: 35 },
        { header: 'Активные', key: 'active_new', width: 16 },
        { header: `Не ходят > ${IDLE_PASS_DAYS} дн.`, key: 'idle_new', width: 18 },
        { header: 'Всего старых', key: 'old_total', width: 28 },
        { header: `Используются старые (${OLD_PASS_USAGE_WINDOW_DAYS} дн.)`, key: 'old_used', width: 28 },
      ];
      ws.getRow(1).font = { bold: true };
      // Точки доступа — свёрнутая группа строк под строкой подрядчика («+» слева в Excel).
      ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };
      for (const r of rows) {
        ws.addRow({
          org_name: r.org_name,
          issued_new: r.issued_new,
          active_new: r.active_new,
          idle_new: r.idle_new,
          old_total: r.old_total,
          old_used: r.old_used,
        });
        for (const p of pointsByOrg.get(r.org_department_id) ?? []) {
          // Число активных на точке — в колонке C, под тем же «Активные», что оно детализирует.
          const pointRow = ws.addRow([`    ${p.access_point_name ?? 'Без точек'}`, null, p.passes_count]);
          pointRow.outlineLevel = 1;
          pointRow.hidden = true;
        }
      }
      if (rows.length > 1) {
        const total = rows.reduce(
          (acc, r) => ({
            issued_new: acc.issued_new + r.issued_new,
            active_new: acc.active_new + r.active_new,
            idle_new: acc.idle_new + r.idle_new,
            old_total: acc.old_total + r.old_total,
            old_used: acc.old_used + r.old_used,
          }),
          { issued_new: 0, active_new: 0, idle_new: 0, old_total: 0, old_used: 0 },
        );
        const totalRow = ws.addRow({ org_name: 'Итого', ...total });
        totalRow.font = { bold: true };
      }

      if (accessPoints.length > 0) {
        const apNote = ws.addRow([
          'Точки доступа раскрываются кнопкой «+» слева от строки подрядчика.'
          + ' У пропуска может быть несколько точек — сумма по точкам больше числа активных пропусков',
        ]);
        apNote.font = { italic: true };
      }

      // Детализация выданных (текущие одобренные держатели) — на том же листе,
      // через пустую строку после сводки. Шапка — addRow массивом (ws.columns занят сводкой).
      if (details.length > 0) {
        ws.addRow([]);
        const detailsHeader = ws.addRow(['Подрядчик', 'ФИО', '№ пропуска ФОТ', '№ Sigur (W26)', 'Дата выдачи']);
        detailsHeader.font = { bold: true };
        for (const d of details) {
          ws.addRow([d.org_name, d.holder_name, d.pass_number, decodeW26(d.card_uid) ?? '—', d.issued_on]);
        }
      }

      // Не ходящие — своим условием, не внутри детализации: за период выданных может не быть,
      // а не ходящие (состояние «на сейчас») — есть.
      if (idle.length > 0) {
        ws.addRow([]);
        ws.addRow([`Не ходят больше ${IDLE_PASS_DAYS} дней`]).font = { bold: true };
        const idleHeader = ws.addRow([
          'Подрядчик', 'ФИО', '№ пропуска ФОТ', 'Последний проход', 'Точка последнего прохода', 'Дней без проходов',
          'Заблокирован',
        ]);
        idleHeader.font = { bold: true };
        for (const i of idle) {
          ws.addRow([
            i.org_name, i.holder_name, i.pass_number,
            i.last_event_date ?? 'не было', i.last_access_point ?? '—', i.days_idle,
            formatIdleBlockedCell(i),
          ]);
        }
      }

      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      const baseName = orgFilter ? (nameById.get(orgFilter) ?? 'Подрядчик') : 'Все подрядчики';
      const safeOrg = baseName.replace(/[\\/:*?"<>|]+/g, '_').trim();
      const fileName = `Статистика_пропусков_${safeOrg}${statsPeriodFileSuffix(dateFrom, dateTo)}.xlsx`;

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition',
        `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(buf);
    } catch (error) {
      if (error instanceof StatsPeriodValidationError) {
        res.status(400).json({ success: false, error: 'Некорректный период' });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректная организация' });
        return;
      }
      console.error('Contractor exportPassStats error:', error);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Не удалось сформировать файл' });
      }
    }
  },

  /**
   * GET /passes/:id/history — история ФИО и решений по пропуску (для модалки
   * timeline в админке).
   */
  async getPassHistoryAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const passId = req.params.id;
      const holders = await query(
        `SELECT h.id, h.holder_name, h.valid_from, h.valid_until,
                up.full_name AS changed_by_name,
                h.submission_id, h.approved_at,
                upa.full_name AS approved_by_name
           FROM contractor_pass_holders h
           LEFT JOIN user_profiles up  ON up.id = h.changed_by
           LEFT JOIN user_profiles upa ON upa.id = h.approved_by
          WHERE h.pass_id = $1::uuid
          ORDER BY h.valid_from ASC, h.created_at ASC`,
        [passId],
      );
      const decisions = await query(
        `SELECT d.id, d.submission_id, d.decision, d.decided_at, d.reason, d.access_point_names,
                up.full_name AS decided_by_name
           FROM contractor_submission_decisions d
           LEFT JOIN user_profiles up ON up.id = d.decided_by
          WHERE d.pass_id = $1::uuid
          ORDER BY d.decided_at DESC`,
        [passId],
      );
      // Изменения точек доступа (массовое добавление со страницы SIGUR) — из audit_logs.
      const accessPointEvents = await query(
        `SELECT a.id, a.created_at, a.details, up.full_name AS changed_by_name
           FROM audit_logs a
           LEFT JOIN user_profiles up ON up.id = a.user_id
          WHERE a.entity_type = 'contractor_pass'
            AND a.entity_id = $1
            AND a.action = 'CONTRACTOR_PASS_ACCESS_POINTS_ADDED'
          ORDER BY a.created_at DESC`,
        [passId],
      );
      // Исправления ФИО из «Мониторинга» — строку владельца правят на месте, след только в аудите.
      const renameEvents = await query(
        `SELECT a.id, a.created_at,
                a.details->>'old_name' AS old_name,
                a.details->>'new_name' AS new_name,
                up.full_name AS changed_by_name
           FROM audit_logs a
           LEFT JOIN user_profiles up ON up.id = a.user_id
          WHERE a.entity_type = 'contractor_pass'
            AND a.entity_id = $1
            AND a.action = 'CONTRACTOR_PASS_HOLDER_RENAMED'
          ORDER BY a.created_at DESC`,
        [passId],
      );
      res.json({ success: true, data: { holders, decisions, accessPointEvents, renameEvents } });
    } catch (error) {
      console.error('Contractor getPassHistoryAdmin error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить историю' });
    }
  },

  /**
   * GET /passes/:id/events?date_from=&date_to= — проходы СКУД текущего держателя
   * пропуска. Отдельный эндпоинт, а не /api/skud/employee-events/:id: тот гейтится
   * страницами /employee|/staff-control|/timesheet (ensureEmployeeEventsAccess),
   * и админ подрядчиков получил бы 403.
   *
   * Главное правило — не приписать нынешнему держателю проходы предыдущего.
   * Пропуск это переиспользуемый слот, поэтому нижняя граница выборки:
   *   greatest(начало периода, valid_from, approved_at)
   * Именно approved_at, а не valid_from: valid_from вводит подрядчик руками,
   * фактическая выдача происходит при одобрении заявки (так же считается дата
   * выдачи в fetchContractorPassDetails). Держатель без approved_at — заявка ещё
   * не одобрена, выдачи не было: отдаём holder_not_approved и пустой список.
   *
   * Границы считает Postgres (timestamp AT TIME ZONE 'Europe/Moscow'), чтобы не
   * воспроизводить переходы на летнее время в JS. Фильтр идёт по event_at (индекс
   * idx_skud_events_employee_event_at), event_date оставлен для отсечения партиций.
   */
  async passEvents(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const passId = z.string().uuid().parse(req.params.id);
      const { dateFrom, dateTo } = parsePassEventsPeriod(req.query);

      const pass = await queryOne<{
        pass_number: string;
        sigur_employee_id: number | null;
        holder_name: string | null;
        /** date-колонка: парсер postgres.ts отдаёт её строкой 'YYYY-MM-DD'. */
        valid_from: string | null;
        /** timestamptz: приходит объектом Date (парсер 1184 не переопределён). */
        approved_at: Date | null;
      }>(
        `SELECT p.pass_number, p.sigur_employee_id,
                h.holder_name, h.valid_from, h.approved_at
           FROM contractor_passes p
           LEFT JOIN contractor_pass_holders h
             ON h.pass_id = p.id AND h.valid_until IS NULL
          WHERE p.id = $1::uuid`,
        [passId],
      );
      if (!pass) {
        res.status(404).json({ success: false, error: 'Пропуск не найден' });
        return;
      }

      const base = {
        pass_number: pass.pass_number,
        holder_name: pass.holder_name,
        holder_valid_from: pass.valid_from,
        holder_approved_at: pass.approved_at?.toISOString() ?? null,
        date_from: dateFrom,
        date_to: dateTo,
        effective_start_at: null as string | null,
        clipped: false,
        truncated: false,
        events: [] as unknown[],
        internal_points: [] as string[],
      };

      if (!pass.holder_name) {
        res.json({ success: true, data: { ...base, reason: 'no_holder' } });
        return;
      }
      if (!pass.approved_at) {
        res.json({ success: true, data: { ...base, reason: 'holder_not_approved' } });
        return;
      }

      // Границы окна: нижняя — не раньше фактической выдачи, верхняя — полуинтервал
      // [start, end) до МСК-полуночи следующего за date_to дня.
      const bounds = await queryOne<{ start_at: Date; end_at: Date; clipped: boolean }>(
        `SELECT b.start_at, b.end_at, b.start_at > b.period_start AS clipped
           FROM (SELECT ($1::date)::timestamp AT TIME ZONE 'Europe/Moscow' AS period_start,
                        GREATEST(
                          ($1::date)::timestamp AT TIME ZONE 'Europe/Moscow',
                          ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow',
                          $3::timestamptz
                        ) AS start_at,
                        ($4::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow' AS end_at) b`,
        [dateFrom, pass.valid_from ?? dateFrom, pass.approved_at, dateTo],
      );
      if (!bounds) {
        res.status(500).json({ success: false, error: 'Не удалось рассчитать период' });
        return;
      }
      const effectiveStartAt = bounds.start_at.toISOString();
      const withBounds = { ...base, effective_start_at: effectiveStartAt, clipped: bounds.clipped };

      if (bounds.start_at >= bounds.end_at) {
        // Весь период раньше выдачи текущему держателю — показывать нечего.
        res.json({ success: true, data: { ...withBounds, clipped: true } });
        return;
      }

      // Локальные employees.id профиля Sigur. Отдельным запросом до событий:
      // пустая выдача событий иначе неотличима от «профиль не сматчен».
      const employeeRows = pass.sigur_employee_id === null
        ? []
        : await query<{ id: number }>(
          'SELECT id FROM employees WHERE sigur_employee_id = $1::bigint',
          [pass.sigur_employee_id],
        );
      if (employeeRows.length === 0) {
        res.json({ success: true, data: { ...withBounds, reason: 'no_employee' } });
        return;
      }

      const rows = await query<Record<string, unknown>>(
        `SELECT se.id, se.physical_person, se.card_number, se.event_date,
                se.event_time, se.access_point, se.direction
           FROM skud_events se
          WHERE se.employee_id = ANY($1::bigint[])
            AND se.event_at >= $2::timestamptz
            AND se.event_at <  $3::timestamptz
            AND se.event_date BETWEEN $4::date AND $5::date
            AND se.direction IN ('entry', 'exit')
          ORDER BY se.event_date DESC, se.event_time DESC
          LIMIT ${PASS_EVENTS_MAX_ROWS + 1}`,
        [employeeRows.map(r => r.id), bounds.start_at, bounds.end_at, dateFrom, dateTo],
      );

      // Лимит не молчит: обрезанный посередине день дал бы неверные часы,
      // поэтому фронт по truncated прячет итоги и просит сузить период.
      const truncated = rows.length > PASS_EVENTS_MAX_ROWS;
      const internalPoints = await getInternalAccessPoints();

      res.json({
        success: true,
        data: {
          ...withBounds,
          truncated,
          events: truncated ? rows.slice(0, PASS_EVENTS_MAX_ROWS) : rows,
          internal_points: [...internalPoints],
        },
      });
    } catch (error) {
      if (error instanceof StatsPeriodValidationError) {
        res.status(400).json({ success: false, error: error.message || 'Некорректный период' });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректный идентификатор пропуска' });
        return;
      }
      console.error('Contractor passEvents error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить проходы' });
    }
  },

  /**
   * POST /passes/:id/documents — админ/HR правит документы держателя ЛЮБОГО
   * пропуска с держателем (в т.ч. действующего applied/approved): замена патента
   * по письму подрядчика, дозаполнение старых пропусков без документов.
   * Body: комплект документов + expected_updated_at (optimistic lock).
   * Прежние значения уходят снапшотом в contractor_pass_document_history.
   */
  async updatePassDocumentsAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const passId = z.string().uuid().parse(req.params.id);
      const { expected_updated_at } = z
        .object({ expected_updated_at: z.string().min(1).optional() })
        .parse({ expected_updated_at: (req.body as Record<string, unknown> | undefined)?.expected_updated_at });
      // Нормализация — в транзакции после чтения строки: неприсланные СНИЛС/ИНН/КиГ
      // (старый клиент) берутся из БД, а не затираются.
      const parsed = docsBodySchema.parse(req.body);

      type SaveError = { http: number; code?: string; message: string };
      const failWith = (e: SaveError): never => {
        throw Object.assign(new Error(e.message), { __save: e });
      };

      let changedFields: string[] = [];
      await withTransaction(async client => {
        // Блокируем ВСЕ пропуска организации (как в подрядном savePassDocuments):
        // иначе два параллельных админа запишут одинаковый паспорт в разные пропуска.
        // Стабильный ORDER BY id — против взаимных дедлоков.
        const passRes = await client.query<IDocHistoryPass & {
          approval_status: string;
          status: string;
          updated_at: Date | string;
        }>(
          `SELECT id, approval_status, status, updated_at,
                  pass_number, org_department_id, holder_name,
                  ${docColumnsSql()}
             FROM contractor_passes
            WHERE org_department_id = (SELECT org_department_id FROM contractor_passes WHERE id = $1::uuid)
            ORDER BY id
            FOR UPDATE`,
          [passId],
        );
        const pass = passRes.rows.find(r => r.id === passId);
        if (!pass) {
          failWith({ http: 404, message: 'Пропуск не найден' });
          return;
        }
        const next = normalizeDocsPayload(mergeUnsentDocFields(req.body, parsed, pass));
        // Allowlist по status (не путать с approval_status: 'approved' живёт только там).
        if (pass.status === 'in_pool' || pass.status === 'revoked') {
          failWith({ http: 409, message: 'Пропуск свободен или отозван — документы не редактируются' });
          return;
        }
        // Optimistic lock: пока модалка была открыта, пропуск изменил другой пользователь.
        if (expected_updated_at) {
          const currentMs = new Date(pass.updated_at as string | Date).getTime();
          const expectedMs = new Date(expected_updated_at).getTime();
          if (Number.isFinite(expectedMs) && currentMs !== expectedMs) {
            failWith({ http: 409, message: 'Пропуск изменён другим пользователем — обновите страницу и повторите' });
            return;
          }
        }
        // У согласованного/поданного пропуска комплект обязан остаться полным.
        if ((pass.approval_status === 'pending' || pass.approval_status === 'approved') && !isDocsComplete(next)) {
          failWith({
            http: 409,
            code: CONTRACTOR_DOCUMENTS_INCOMPLETE,
            message: 'Документы согласованного пропуска должны остаться заполненными полностью',
          });
          return;
        }
        if (pass.org_department_id) {
          const dup = await findOrgDocDuplicate(client, {
            orgId: pass.org_department_id,
            passId,
            patentNumber: next.patent_number,
            passportNumber: next.passport_series_number,
          });
          if (dup) {
            failWith({ http: 409, code: CONTRACTOR_DOCUMENT_DUPLICATE, message: duplicateMessage(dup) });
            return;
          }
        }
        changedFields = await recordDocHistoryIfChanged(client, pass, next, {
          userId: req.user.id,
          source: 'admin',
        });
        await client.query(
          `UPDATE contractor_passes
              SET passport_series_number = $1,
                  passport_issue_date = $2,
                  birth_date = $3,
                  citizenship = $4,
                  patent_number = $5,
                  patent_issue_date = $6,
                  patent_blank_number = $7,
                  has_residence_permit = $8,
                  residence_permit_number = $9,
                  snils = $11,
                  inn = $12,
                  kig = $13,
                  position = $14,
                  updated_at = now()
            WHERE id = $10::uuid`,
          [
            next.passport_series_number,
            next.passport_issue_date,
            next.birth_date,
            next.citizenship,
            next.patent_number,
            next.patent_issue_date,
            next.patent_blank_number,
            next.has_residence_permit,
            next.residence_permit_number,
            passId,
            next.snils,
            next.inn,
            next.kig,
            next.position,
          ],
        );
      });

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_PASS_DOCUMENTS_UPDATED, {
        entityType: 'contractor_pass',
        entityId: passId,
        details: { changed_fields: changedFields },
      });

      res.json({ success: true, data: { changed_fields: changedFields } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      const save = (error as { __save?: { http: number; code?: string; message: string } }).__save;
      if (save) {
        res.status(save.http).json({ success: false, error: save.message, code: save.code });
        return;
      }
      console.error('Contractor updatePassDocumentsAdmin error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.updatePassDocumentsAdmin' } });
      res.status(500).json({ success: false, error: 'Не удалось сохранить документы' });
    }
  },

  /**
   * GET /passes/:id/documents/history — снапшоты прежних документов держателя
   * (замены патента/паспорта, освобождения пропуска), новые сверху.
   */
  async getPassDocumentsHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'view'))) return;
      const passId = z.string().uuid().parse(req.params.id);
      const rows = await query(
        `SELECT id, holder_name,
                passport_series_number, passport_issue_date, birth_date, citizenship,
                patent_number, patent_issue_date, patent_blank_number,
                has_residence_permit, residence_permit_number,
                snils, inn, kig, position, kig_end_date,
                changed_fields, changed_by_name, changed_source, changed_at
           FROM contractor_pass_document_history
          WHERE pass_id = $1::uuid
          ORDER BY changed_at DESC`,
        [passId],
      );
      res.json({ success: true, data: rows });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor getPassDocumentsHistory error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить историю документов' });
    }
  },

  /**
   * POST /submissions/:id/decide — поштучные решения по заявке.
   * Body: { decisions: [{ pass_id, decision: 'approved'|'rejected', reason?,
   *                       access_point_names?[] }] }
   * approved: rename в Sigur + unblock + access points + status='applied',
   *           approval_status='approved', is_active=true, approved_at/by для holder.
   * rejected: block в Sigur + status='blocked', approval_status='rejected'.
   * Идемпотентно: повторные решения для уже обработанных пропусков игнорируются.
   * По завершении переоценивает агрегатный статус заявки.
   */
  async decideSubmission(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const submissionId = req.params.id;
      const body = z.object({
        decisions: z.array(z.object({
          pass_id: z.string().uuid(),
          decision: z.enum(['approved', 'rejected']),
          reason: z.string().trim().max(1000).optional(),
          access_point_names: z.array(z.string().trim().min(1)).optional(),
          // Срок действия конкретного пропуска (режим «не для всех»). Приоритетнее общего expires_at.
          expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        })).min(1).max(MAX_ACTIVATION_BATCH, {
          message: `За один раз можно активировать не более ${MAX_ACTIVATION_BATCH} сотрудников`,
        }),
        // Общий срок действия (режим «Для всех»). Пишется в Sigur (срок привязки карты)
        // и в contractor_passes.expires_at. Перебивается per-item expires_at.
        expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }).parse(req.body);

      // Дефолт срока — 31.12 текущего года, но не раньше завтрашней даты (без молчаливого ухода в +5 лет).
      const minDate = (() => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); })();
      const endOfYear = `${new Date().getFullYear()}-12-31`;
      const defaultExp = endOfYear >= minDate ? endOfYear : minDate;

      const sub = await queryOne<{ id: string; status: string; org_department_id: string }>(
        'SELECT id, status, org_department_id FROM contractor_submissions WHERE id = $1::uuid',
        [submissionId],
      );
      if (!sub) {
        res.status(404).json({ success: false, error: 'Заявка не найдена' });
        return;
      }
      if (sub.status !== 'pending' && sub.status !== 'partially_applied') {
        res.status(409).json({ success: false, error: 'Заявка уже обработана' });
        return;
      }

      const dryRun = isContractorSigurDryRun();
      const connection = await sigurService.getBackgroundConnectionType();

      const passes = await query<{
        id: string; status: string; sigur_employee_id: number | null;
        holder_name: string | null; submission_id: string | null;
        access_point_names: string[] | null;
        card_uid: string | null;
        pass_number: string; induction_passed: boolean;
        org_department_id: string | null;
      }>(
        `SELECT id, status, sigur_employee_id, holder_name, submission_id, access_point_names,
                card_uid, pass_number, induction_passed, org_department_id
           FROM contractor_passes
          WHERE submission_id = $1::uuid AND id = ANY($2::uuid[])`,
        [submissionId, body.decisions.map(d => d.pass_id)],
      );
      const byId = new Map(passes.map(p => [p.id, p]));

      // Enforcement: открыть (approved) можно только с пройденным инструктажом.
      // Отказ (rejected) — без ограничений. Проверяем до обработки: либо все
      // approved-пропуска с инструктажом, либо 422 со списком (без частичного применения).
      const notInducted = body.decisions
        .filter(d => d.decision === 'approved')
        .map(d => byId.get(d.pass_id))
        .filter((p): p is NonNullable<typeof p> => !!p && !p.induction_passed);
      if (notInducted.length > 0) {
        res.status(422).json({
          success: false,
          error: 'Не пройден вводный инструктаж',
          data: { without_induction: notInducted.map(p => ({ pass_number: p.pass_number, holder_name: p.holder_name })) },
        });
        return;
      }

      const applied: string[] = [];
      const rejected: string[] = [];
      const failures: string[] = [];
      const warnings: string[] = [];
      // Реально активированные в этом запросе (для поиска дублей-однофамильцев и защиты от их блокировки).
      const activatedSigurIds: number[] = [];
      const activatedNames: string[] = [];

      type DecisionOutcome =
        | { kind: 'applied'; passId: string; sigurId: number | null; name: string | null; warnings: string[] }
        | { kind: 'rejected'; passId: string; warnings: string[] }
        | { kind: 'failed'; message: string; warnings: string[] }
        | { kind: 'skipped' };

      // Аудит факта решения по пропуску (и для успеха, и для пойманной ошибки попытки).
      const logDecisionAudit = async (passId: string, decision: 'approved' | 'rejected'): Promise<void> => {
        try {
          await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_SUBMISSION_PASS_DECIDED, {
            entityType: 'contractor_pass',
            entityId: passId,
            details: { decision, submission_id: submissionId },
          });
        } catch (auditError) {
          console.error('Contractor decideSubmission audit error:', auditError);
        }
      };

      // Обработка одного решения. Никогда не бросает — всегда возвращает исход (для параллельного прогона).
      const processDecision = async (dec: (typeof body.decisions)[number]): Promise<DecisionOutcome> => {
        const pass = byId.get(dec.pass_id);
        if (!pass) {
          return { kind: 'failed', message: `pass ${dec.pass_id}: не принадлежит заявке`, warnings: [] };
        }
        // Идемпотентность: уже обработанные пропуска пропускаем.
        if (pass.status === 'applied' || (pass.status === 'blocked' && (pass.submission_id !== submissionId))) {
          return { kind: 'skipped' };
        }

        const localWarnings: string[] = [];

        if (dec.decision === 'approved') {
          if (!pass.holder_name) {
            return { kind: 'failed', message: `pass ${pass.id}: нет ФИО`, warnings: localWarnings };
          }
          if (pass.sigur_employee_id == null) {
            return { kind: 'failed', message: `pass ${pass.id}: профиль не создан в Sigur`, warnings: localWarnings };
          }
          // Срок действия: per-item приоритетнее общего, иначе дефолт (31.12, не раньше завтра).
          const itemExp = dec.expires_at ?? body.expires_at ?? defaultExp;
          if (itemExp < minDate) {
            return { kind: 'failed', message: `pass ${pass.id}: срок действия раньше завтрашней даты`, warnings: localWarnings };
          }
          const itemExpIso = new Date(`${itemExp}T23:59:59`).toISOString();
          // Резолв точек доступа (приоритет — из decision, иначе из пропуска).
          const names = dec.access_point_names ?? pass.access_point_names ?? [];
          // Актуальный профиль пропуска: удалённый в Sigur пересоздаётся (новый id).
          let passSigurId = Number(pass.sigur_employee_id);
          try {
            let resolvedIds: number[] = [];
            if (!dryRun && names.length > 0) {
              const resolved = await resolveAccessPointNamesToIds(names, connection);
              resolvedIds = resolved.accessPointIds;
              if (resolved.unmatchedNames.length > 0) {
                localWarnings.push(`pass ${pass.id}: точки не сопоставлены: ${resolved.unmatchedNames.join(', ')}`);
              }
            }

            if (!dryRun) {
              // Карта обязана быть привязана: иначе пропуск нельзя активировать.
              // Идемпотентно: создаст карту из UID/W26 при отсутствии, иначе продлит/перепривяжет.
              if (!pass.card_uid) {
                throw new Error('нет UID карты');
              }
              // Профиль мог быть удалён или «уволен» в Sigur — привести в порядок до карты.
              const profile = await ensurePassProfileReady(
                {
                  id: pass.id,
                  passNumber: pass.pass_number,
                  sigurEmployeeId: passSigurId,
                  orgDepartmentId: pass.org_department_id,
                },
                req.user.id,
                connection,
              );
              passSigurId = profile.sigurEmployeeId;
              const cardBind = await assignSigurEmployeeCardBinding(
                passSigurId,
                [pass.card_uid],
                itemExpIso,
                connection,
                true,
                { expectedHolderName: pass.holder_name ?? undefined, reassignPolicy: 'safe-only' },
              );
              if (cardBind.reassigned && cardBind.previousSigurEmployeeId) {
                localWarnings.push(
                  `pass ${pass.id}: карта перенесена с профиля ${cardBind.previousSigurEmployeeId} → ${passSigurId}`,
                );
                console.log(
                  `[contractor-approve] card reassigned pass=${pass.id} from=${cardBind.previousSigurEmployeeId} to=${passSigurId}`,
                );
              }

              // См. комментарий в approveSubmission: лок профиля + проверка ЧС.
              await withSigurProfileGuard(passSigurId, () => updateSigurEmployee(
                passSigurId,
                { name: pass.holder_name ?? undefined, blocked: false },
                connection,
              ));
              // Пустой выбор точек → очищаем все (resolvedIds=[]). Непустой с сопоставленными →
              // ставим ровно их. Непустой, но всё не сопоставилось (names>0, resolvedIds=0) →
              // НЕ трогаем текущие, остаётся только warning выше.
              if (names.length === 0 || resolvedIds.length > 0) {
                await replaceSigurEmployeeAccessPoints(passSigurId, resolvedIds, connection);
              }
            }

            await withTransaction(async client => {
              await client.query(
                `UPDATE contractor_passes
                    SET status = 'applied',
                        approval_status = 'approved',
                        is_active = true,
                        access_point_names = $1::text[],
                        expires_at = COALESCE($3::date, expires_at),
                        updated_at = now()
                  WHERE id = $2::uuid`,
                [names.length ? names : null, pass.id, itemExp],
              );
              // Привязываем одобрение к открытой строке владельца.
              await client.query(
                `UPDATE contractor_pass_holders
                    SET approved_by = $1::uuid, approved_at = now()
                  WHERE pass_id = $2::uuid AND valid_until IS NULL AND approved_at IS NULL`,
                [req.user.id, pass.id],
              );
              // См. комментарий в approveSubmission: без записи вернулась бы старая причина блокировки.
              if (!dryRun) {
                await auditService.logWithClient(client, {
                  user_id: req.user.id,
                  action: 'UPDATE_EMPLOYEE',
                  entity_type: 'sigur_employee',
                  entity_id: String(passSigurId),
                  details: { action: 'unblock', source: 'contractor_approve', pass_id: pass.id },
                });
              }
              await client.query(
                `INSERT INTO contractor_submission_decisions
                   (submission_id, pass_id, decision, decided_by, reason, access_point_names)
                 VALUES ($1::uuid, $2::uuid, 'approved', $3::uuid, $4, $5::text[])`,
                [submissionId, pass.id, req.user.id, dec.reason ?? null, names.length ? names : null],
              );
            });
            await logDecisionAudit(pass.id, 'approved');
            return {
              kind: 'applied',
              passId: pass.id,
              sigurId: passSigurId,
              name: pass.holder_name ?? null,
              warnings: localWarnings,
            };
          } catch (e) {
            await logDecisionAudit(pass.id, 'approved');
            return { kind: 'failed', message: `pass ${pass.id}: ${e instanceof Error ? e.message : String(e)}`, warnings: localWarnings };
          }
        }

        // rejected
        try {
          if (!dryRun && pass.sigur_employee_id != null) {
            try {
              await updateSigurEmployee(pass.sigur_employee_id, { blocked: true }, connection);
            } catch (sigurError) {
              localWarnings.push(`pass ${pass.id} block: ${sigurError instanceof Error ? sigurError.message : String(sigurError)}`);
            }
          }
          await withTransaction(async client => {
            await client.query(
              `UPDATE contractor_passes
                  SET status = 'blocked',
                      approval_status = 'rejected',
                      is_active = false,
                      updated_at = now()
                WHERE id = $1::uuid`,
              [pass.id],
            );
            await client.query(
              `INSERT INTO contractor_submission_decisions
                 (submission_id, pass_id, decision, decided_by, reason)
               VALUES ($1::uuid, $2::uuid, 'rejected', $3::uuid, $4)`,
              [submissionId, pass.id, req.user.id, dec.reason ?? null],
            );
          });
          await logDecisionAudit(pass.id, 'rejected');
          return { kind: 'rejected', passId: pass.id, warnings: localWarnings };
        } catch (e) {
          await logDecisionAudit(pass.id, 'rejected');
          return { kind: 'failed', message: `pass ${pass.id}: ${e instanceof Error ? e.message : String(e)}`, warnings: localWarnings };
        }
      };

      // Параллельная обработка с ограничением: Sigur-HTTP троттлится глобальным семафором,
      // порядок исходов сохранён. Снимает таймаут массовой активации (был серийный for…of).
      const outcomes = await runWithConcurrency(body.decisions, ACTIVATION_CONCURRENCY, processDecision);
      for (const outcome of outcomes) {
        if ('warnings' in outcome && outcome.warnings.length) warnings.push(...outcome.warnings);
        switch (outcome.kind) {
          case 'applied':
            applied.push(outcome.passId);
            if (outcome.sigurId != null) activatedSigurIds.push(outcome.sigurId);
            if (outcome.name) activatedNames.push(outcome.name);
            break;
          case 'rejected':
            rejected.push(outcome.passId);
            break;
          case 'failed':
            failures.push(outcome.message);
            break;
          case 'skipped':
            break;
        }
      }

      // Переоценка агрегатного статуса заявки.
      const counts = await queryOne<{
        total: string; pending: string; approved: string; rejected: string;
      }>(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE approval_status = 'pending')::text AS pending,
                COUNT(*) FILTER (WHERE approval_status = 'approved')::text AS approved,
                COUNT(*) FILTER (WHERE approval_status = 'rejected')::text AS rejected
           FROM contractor_passes WHERE submission_id = $1::uuid`,
        [submissionId],
      );
      const total = Number(counts?.total ?? 0);
      const pending = Number(counts?.pending ?? 0);
      const approvedCount = Number(counts?.approved ?? 0);
      const rejectedCount = Number(counts?.rejected ?? 0);

      const finalStatus = computeSubmissionStatus(sub.status, {
        total, pending, approved: approvedCount, rejected: rejectedCount,
      });

      const applyError = [...failures, ...warnings];
      await execute(
        `UPDATE contractor_submissions
            SET status = $1,
                reviewed_by = $2::uuid,
                reviewed_at = CASE WHEN $1 IN ('approved','rejected','partially_applied') THEN now() ELSE reviewed_at END,
                apply_error = $3
          WHERE id = $4::uuid`,
        [finalStatus, req.user.id, applyError.length ? applyError.join('; ') : null, submissionId],
      );

      // Поиск дублей-однофамильцев только что активированных. Набор активированных и список
      // кандидатов — серверно-авторитетные: сохраняем батч, клиент сможет лишь блокировать
      // строку из allow-list (candidates), но не активированных (activated_sigur_ids).
      let batchId: string | null = null;
      let duplicates: IDuplicateRow[] = [];
      if (activatedNames.length > 0) {
        try {
          duplicates = await findDuplicatesForNames(activatedNames, activatedSigurIds);
          if (duplicates.length > 0) {
            // Оппортунистическая TTL-очистка старых батчей (сутки).
            await execute(
              `DELETE FROM contractor_activation_batches WHERE created_at < now() - interval '1 day'`,
            );
            const row = await queryOne<{ id: string }>(
              `INSERT INTO contractor_activation_batches
                 (submission_id, created_by, activated_sigur_ids, candidates)
               VALUES ($1::uuid, $2::uuid, $3::bigint[], $4::jsonb)
               RETURNING id`,
              [submissionId, req.user.id, activatedSigurIds, JSON.stringify(duplicates)],
            );
            batchId = row?.id ?? null;
          }
        } catch (dupError) {
          // Поиск дублей не должен ломать основной результат активации.
          console.error('Contractor decideSubmission duplicates error:', dupError);
          duplicates = [];
          batchId = null;
        }
      }

      res.json({
        success: true,
        data: {
          status: finalStatus,
          applied: applied.length,
          rejected: rejected.length,
          failed: failures.length,
          errors: failures,
          warnings,
          batch_id: batchId,
          duplicates,
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor decideSubmission error:', error);
      res.status(500).json({ success: false, error: 'Не удалось обработать решения' });
    }
  },

  /**
   * POST /duplicates/block — блокировка старого дубля-однофамильца только что активированного.
   * Body: { batch_id, sigur_employee_id }. Цель берётся ТОЛЬКО из серверного allow-list батча
   * (candidates) и не может совпадать с активированными (activated_sigur_ids).
   * - подрядный пропуск: номерная карта → возврат в пул (enqueueRevoke, воркер блокирует в Sigur);
   *   без карты → удаление профиля в Sigur + status='revoked';
   * - штатный сотрудник: увольнение (блок в Sigur + перенос в «Уволенные»).
   */
  async blockDuplicate(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const { batch_id, sigur_employee_id } = z.object({
        batch_id: z.string().uuid(),
        sigur_employee_id: z.number().int(),
      }).parse(req.body);

      const batch = await queryOne<{
        id: string; created_by: string; created_at: string;
        activated_sigur_ids: Array<number | string>; candidates: IDuplicateRow[];
      }>(
        `SELECT id, created_by, created_at, activated_sigur_ids, candidates
           FROM contractor_activation_batches WHERE id = $1::uuid`,
        [batch_id],
      );
      if (!batch || batch.created_by !== req.user.id) {
        res.status(404).json({ success: false, error: 'Батч активации не найден' });
        return;
      }
      if (new Date(batch.created_at).getTime() < Date.now() - 24 * 60 * 60 * 1000) {
        res.status(410).json({ success: false, error: 'Батч активации устарел — откройте пропуска заново' });
        return;
      }
      // Защита: только что активированного сотрудника блокировать нельзя.
      if ((batch.activated_sigur_ids ?? []).map(Number).includes(sigur_employee_id)) {
        res.status(409).json({ success: false, error: 'Нельзя заблокировать только что активированного сотрудника' });
        return;
      }
      const candidate = (batch.candidates ?? []).find(c => Number(c.sigur_employee_id) === sigur_employee_id);
      if (!candidate) {
        res.status(409).json({ success: false, error: 'Цель не является подтверждённым дублем' });
        return;
      }

      const dryRun = isContractorSigurDryRun();
      const connection = await sigurService.getBackgroundConnectionType();

      if (candidate.source === 'contractor_pass') {
        if (!candidate.pass_id) {
          res.status(409).json({ success: false, error: 'У дубля нет пропуска' });
          return;
        }
        // Live-recheck: пропуск всё ещё активен, тот же профиль Sigur и тот же держатель
        // (при смене держателя профиль сохраняется — кнопка задела бы другого человека).
        const pass = await queryOne<{
          status: string; is_active: boolean; card_uid: string | null; sigur_employee_id: number | string | null;
          holder_name: string | null;
        }>(
          `SELECT p.status, p.is_active, p.card_uid, p.sigur_employee_id,
                  COALESCE(h.holder_name, p.holder_name) AS holder_name
             FROM contractor_passes p
             LEFT JOIN contractor_pass_holders h ON h.pass_id = p.id AND h.valid_until IS NULL
            WHERE p.id = $1::uuid`,
          [candidate.pass_id],
        );
        if (!pass || Number(pass.sigur_employee_id) !== sigur_employee_id
            || (pass.status !== 'applied' && !pass.is_active)) {
          res.status(409).json({ success: false, error: 'Состояние пропуска изменилось — обновите список' });
          return;
        }
        if ((pass.holder_name ?? '').trim() !== (candidate.full_name ?? '').trim()) {
          res.status(409).json({ success: false, error: 'Держатель пропуска сменился — обновите список' });
          return;
        }
        if (await isActiveStaffProfile(sigur_employee_id)) {
          res.status(409).json({ success: false, error: STAFF_PASS_REVOKE_FORBIDDEN_MESSAGE });
          return;
        }

        let action: 'returned_to_pool' | 'deleted';
        if (pass.card_uid) {
          // Номерная карта — возврат в пул; фоновый воркер заблокирует и перенесёт профиль в Sigur.
          await enqueueRevoke({ passId: candidate.pass_id, userId: req.user.id, rejectStaff: true });
          action = 'returned_to_pool';
        } else {
          // Без карты — удалить профиль в Sigur и списать пропуск.
          if (!dryRun) {
            try {
              await deleteSigurEmployee(sigur_employee_id, connection);
            } catch (delError) {
              const m = delError instanceof Error ? delError.message : String(delError);
              if (!/not found|не найден|404/i.test(m)) throw delError;
            }
          }
          await withTransaction(async client => {
            await client.query(
              `UPDATE contractor_passes
                  SET status = 'revoked', is_active = false, updated_at = now()
                WHERE id = $1::uuid AND sigur_employee_id = $2
                  AND (status = 'applied' OR is_active = true)`,
              [candidate.pass_id, sigur_employee_id],
            );
            await client.query(
              `UPDATE contractor_pass_holders SET valid_until = current_date
                WHERE pass_id = $1::uuid AND valid_until IS NULL`,
              [candidate.pass_id],
            );
          });
          action = 'deleted';
        }

        await auditService.logFromRequest(req, req.user.id, 'UPDATE_EMPLOYEE', {
          entityType: 'contractor_pass',
          entityId: candidate.pass_id,
          details: { action: 'duplicate_block', mode: action, sigur_employee_id },
        });
        res.json({ success: true, data: { action, dry_run: dryRun } });
        return;
      }

      // source === 'employee' — увольнение штатного дубля (блок в Sigur + перенос в «Уволенные»).
      const emp = await queryOne<{ id: number }>(
        `SELECT id FROM employees WHERE sigur_employee_id = $1 LIMIT 1`,
        [sigur_employee_id],
      );
      if (!emp) {
        res.status(409).json({ success: false, error: 'Сотрудник не найден' });
        return;
      }
      const employeeId = Number(emp.id);
      const existing = await loadEmployeeLifecycleRow(employeeId);
      if (!existing || existing.employment_status === 'fired') {
        res.status(409).json({ success: false, error: 'Сотрудник уже уволен или недоступен' });
        return;
      }
      // Штатного окно не увольняет (и в dry-run не отвечает «уволен»); под блокировкой
      // строки то же правило повторяет операция увольнения (rejectStaff).
      if (await isActiveStaffEmployee(employeeId)) {
        res.status(409).json({ success: false, error: STAFF_DISMISS_FORBIDDEN_MESSAGE });
        return;
      }
      if (dryRun) {
        res.json({ success: true, data: { action: 'dismissed', dry_run: true } });
        return;
      }
      const today = new Date().toISOString().slice(0, 10);
      const dismissalDate = existing.hire_date && today < existing.hire_date ? existing.hire_date : today;
      // Событие истории пишет durable-операция увольнения (миграция 261).
      const { fromDepartmentId } = await applyDismissalImmediately({
        employeeId,
        existing,
        dismissalDate,
        userId: req.user.id,
        source: 'contractor_admin',
        rejectStaff: true,
      });
      employeeCache.invalidate(employeeId);
      await auditService.logFromRequest(req, req.user.id, 'FIRE_EMPLOYEE', {
        entityType: 'employee',
        entityId: String(employeeId),
        details: { source: 'contractor_duplicate_block', dismissal_date: dismissalDate, sigur_employee_id, from_department_id: fromDepartmentId },
      });
      res.json({ success: true, data: { action: 'dismissed', dry_run: false } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      const httpStatus = getHttpErrorStatus(error);
      if (httpStatus) {
        res.status(httpStatus).json({
          success: false,
          error: getErrorMessage(error, 'Не удалось заблокировать дубль'),
        });
        return;
      }
      console.error('Contractor blockDuplicate error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.blockDuplicate' } });
      res.status(500).json({ success: false, error: 'Не удалось заблокировать дубль' });
    }
  },

  /** POST /submissions/:id/reject — отклонение. Body: { comment }. Sigur не трогаем. */
  async rejectSubmission(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const submissionId = req.params.id;
      const { comment } = z.object({
        comment: z.string().trim().max(1000).optional(),
      }).parse(req.body);

      const sub = await queryOne<{ id: string; status: string }>(
        'SELECT id, status FROM contractor_submissions WHERE id = $1::uuid',
        [submissionId],
      );
      if (!sub) {
        res.status(404).json({ success: false, error: 'Заявка не найдена' });
        return;
      }
      if (sub.status !== 'pending') {
        res.status(409).json({ success: false, error: 'Заявку нельзя отклонить' });
        return;
      }

      await withTransaction(async client => {
        // Возвращаем пропуска заявки в 'assigned' (ФИО сохраняем — подрядчик
        // может поправить и переотправить); отвязываем от заявки.
        await client.query(
          `UPDATE contractor_passes
              SET status = 'assigned',
                  approval_status = 'not_submitted',
                  submission_id = NULL,
                  updated_at = now()
            WHERE submission_id = $1::uuid AND status IN ('submitted', 'blocked')`,
          [submissionId],
        );
        // Открытые строки истории владельца — отвязываем от заявки.
        await client.query(
          `UPDATE contractor_pass_holders
              SET submission_id = NULL
            WHERE submission_id = $1::uuid AND valid_until IS NULL`,
          [submissionId],
        );
        // Откат staged-строк ростера (legacy, пусто для нового потока).
        await client.query(
          `DELETE FROM contractor_roster
            WHERE submission_id = $1::uuid AND state = 'pending_add'`,
          [submissionId],
        );
        await client.query(
          `UPDATE contractor_roster SET state = 'active' WHERE submission_id = $1::uuid AND state = 'pending_remove'`,
          [submissionId],
        );
        await client.query(
          `UPDATE contractor_roster
              SET assigned_pass_id = NULL, submission_id = NULL, updated_at = now()
            WHERE submission_id = $1::uuid`,
          [submissionId],
        );
        await client.query(
          `UPDATE contractor_submissions
              SET status = 'rejected', reviewed_by = $1::uuid, reviewed_at = now(), comment = $2
            WHERE id = $3::uuid`,
          [req.user.id, comment ?? null, submissionId],
        );
      });

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_SUBMISSION_REJECTED, {
        entityType: 'contractor_submission',
        entityId: submissionId,
        details: { comment: comment ?? null },
      });

      res.json({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor rejectSubmission error:', error);
      res.status(500).json({ success: false, error: 'Не удалось отклонить заявку' });
    }
  },

  /**
   * POST /submissions/:id/reject-passes — отклонить ВЫДЕЛЕННЫЕ пропуска заявки.
   * Body: { pass_ids: uuid[], comment? }.
   * Выбранные pending-пропуска возвращаются в пул подрядчика ПУСТЫМИ (ФИО очищается),
   * как штатный assigned-слот: org_department_id / sigur_employee_id / card_uid СОХРАНЯЮТСЯ
   * (Sigur-профиль — переиспользуемый контейнер, см. миграцию 178). Открытая строка истории
   * владельца закрывается (valid_until), не удаляется. Sigur трогаем только для changeHolder-
   * пропусков (status='blocked' до очистки) — возвращаем профиль к нейтральному виду.
   */
  async rejectSubmissionPasses(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const submissionId = req.params.id;
      const { pass_ids, comment } = z.object({
        pass_ids: z.array(z.string().uuid()).min(1).max(MAX_ACTIVATION_BATCH),
        comment: z.string().trim().max(1000).optional(),
      }).parse(req.body);

      const sub = await queryOne<{ id: string; status: string }>(
        'SELECT id, status FROM contractor_submissions WHERE id = $1::uuid',
        [submissionId],
      );
      if (!sub) {
        res.status(404).json({ success: false, error: 'Заявка не найдена' });
        return;
      }
      if (sub.status !== 'pending' && sub.status !== 'partially_applied') {
        res.status(409).json({ success: false, error: 'Заявка уже обработана' });
        return;
      }

      // 1) Очистка holder-состояния ТОЛЬКО реально pending-пропусков (guard approval_status='pending'
      //    защищает активные/одобренные пропуска от stale/malicious id). Контейнер
      //    (sigur_employee_id / card_uid / org_department_id) и дефолты слота сохраняем.
      const returned = await withTransaction(async client => {
        // 0) Сначала под блокировкой — только реально возвращаемые пропуска (та же заявка,
        //    pending). Документы ушедших держателей — в историю и очистить, чтобы при
        //    повторной выдаче слота они не достались новому человеку. Пользовательские
        //    pass_ids напрямую не используются: посторонний id документы не теряет.
        const eligible = await client.query<{ id: string }>(
          `SELECT id FROM contractor_passes
            WHERE submission_id = $1::uuid
              AND id = ANY($2::uuid[])
              AND approval_status = 'pending'
            ORDER BY id
            FOR UPDATE`,
          [submissionId, pass_ids],
        );
        const eligibleIds = eligible.rows.map(r => r.id);
        await resetPassDocuments(client, eligibleIds, { userId: req.user.id, source: 'holder_reset' });

        const upd = await client.query<{
          id: string; pass_number: string; sigur_employee_id: number | null; old_status: string;
        }>(
          `WITH locked AS (
             SELECT id, pass_number, sigur_employee_id, status AS old_status
               FROM contractor_passes
              WHERE submission_id = $1::uuid
                AND id = ANY($2::uuid[])
                AND approval_status = 'pending'
              FOR UPDATE
           )
           UPDATE contractor_passes p
              SET status          = 'assigned',
                  approval_status = 'not_submitted',
                  holder_name     = NULL,
                  submission_id   = NULL,
                  is_active       = false,
                  updated_at      = now()
             FROM locked
            WHERE p.id = locked.id
           RETURNING p.id, locked.pass_number, locked.sigur_employee_id, locked.old_status`,
          [submissionId, eligibleIds],
        );
        const rows = upd.rows;

        if (rows.length > 0) {
          // 2) Закрыть открытые строки истории владельца ТОЛЬКО по возвращённым id
          //    (не DELETE — сохраняем историю попытки).
          await client.query(
            `UPDATE contractor_pass_holders
                SET valid_until = now()
              WHERE pass_id = ANY($1::uuid[]) AND valid_until IS NULL`,
            [rows.map(r => r.id)],
          );
        }

        // 3) Пересчёт агрегатного статуса заявки (LEFT JOIN — корректный total=0 после ухода
        //    последнего pending). Паттерн повторяет enqueueRevoke.
        const agg = await client.query<{
          current: string; total: string; pending: string; approved: string; rejected: string;
        }>(
          `SELECT s.status AS current,
                  COUNT(p.*)::text                                              AS total,
                  COUNT(p.*) FILTER (WHERE p.approval_status = 'pending')::text   AS pending,
                  COUNT(p.*) FILTER (WHERE p.approval_status = 'approved')::text  AS approved,
                  COUNT(p.*) FILTER (WHERE p.approval_status = 'rejected')::text  AS rejected
             FROM contractor_submissions s
             LEFT JOIN contractor_passes p ON p.submission_id = s.id
            WHERE s.id = $1::uuid
            GROUP BY s.status`,
          [submissionId],
        );
        const row = agg.rows[0];
        if (row) {
          const counts = {
            total: Number(row.total),
            pending: Number(row.pending),
            approved: Number(row.approved),
            rejected: Number(row.rejected),
          };
          const next = computeSubmissionStatus(row.current, counts);
          if (next !== row.current) {
            const stampReviewed = counts.pending === 0;
            await client.query(
              `UPDATE contractor_submissions
                  SET status = $1,
                      reviewed_by = $2::uuid,
                      reviewed_at = ${stampReviewed ? 'COALESCE(reviewed_at, now())' : 'reviewed_at'}
                WHERE id = $3::uuid AND status IN ('pending', 'partially_applied')`,
              [next, req.user.id, submissionId],
            );
          }
        }

        return rows;
      });

      // 4) Sigur (после коммита, best-effort): нейтрализуем профиль-контейнер ТОЛЬКО для changeHolder
      //    (old_status='blocked'); первичные pending ('submitted') уже 'Пропуск NN'+blocked.
      //    sigur_employee_id СОХРАНЯЕМ. Профили pending и так заблокированы — ошибка не открывает доступ.
      const warnings: string[] = [];
      if (!isContractorSigurDryRun()) {
        const toNeutralize = returned.filter(r => r.old_status === 'blocked' && r.sigur_employee_id != null);
        if (toNeutralize.length > 0) {
          const connection = await sigurService.getBackgroundConnectionType();
          for (const r of toNeutralize) {
            try {
              await updateSigurEmployee(
                r.sigur_employee_id as number,
                { name: `Пропуск ${r.pass_number}`, blocked: true },
                connection,
              );
            } catch (sigurError) {
              warnings.push(`Пропуск ${r.pass_number}: ${sigurError instanceof Error ? sigurError.message : String(sigurError)}`);
            }
          }
        }
      }

      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_SUBMISSION_PASS_DECIDED, {
        entityType: 'contractor_submission',
        entityId: submissionId,
        details: { decision: 'rejected', returned_count: returned.length, comment: comment ?? null },
      });

      const after = await queryOne<{ status: string }>(
        'SELECT status FROM contractor_submissions WHERE id = $1::uuid',
        [submissionId],
      );

      res.json({
        success: true,
        data: { returned: returned.length, status: after?.status ?? sub.status, warnings },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Contractor rejectSubmissionPasses error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.rejectSubmissionPasses' } });
      res.status(500).json({ success: false, error: 'Не удалось отклонить выделенные пропуска' });
    }
  },

  /**
   * Освободить пропуск: обнулить ФИО держателя, персональные документы и параметры
   * выдачи (объекты/точки/срок), вернуть пропуск в состояние пустого assigned-слота
   * того же подрядчика и заблокировать профиль ушедшего в Sigur. Нужно, когда человек
   * уволился, чтобы подрядчик мог выдать этот номер заново.
   *
   * Безопасность данных: Sigur блокируется ВНУТРИ транзакции под FOR UPDATE по одному
   * пропуску — если Sigur упал, БД откатывается (не бывает «свободен в БД, но доступ жив»).
   * Сохраняем только контейнер слота: card_uid / sigur_employee_id / org_department_id /
   * pass_number. object_ids / access_point_names / expires_at и персональные документы —
   * это данные конкретного держателя, их обязательно очищаем, иначе новый человек
   * унаследует чужие права/документы.
   */
  async clearPassHolder(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const passId = z.string().uuid().parse(req.params.id);

      type SaveError = { http: number; message: string };
      const failWith = (e: SaveError): never => {
        throw Object.assign(new Error(e.message), { __save: e });
      };

      const dryRun = isContractorSigurDryRun();

      const snapshot = await withTransaction(async client => {
        const passRes = await client.query<IDocHistoryPass & {
          status: string;
          is_active: boolean;
          sigur_employee_id: number | null;
          submission_id: string | null;
          has_open_holder: boolean;
        }>(
          `SELECT p.id, p.pass_number, p.status, p.is_active, p.holder_name,
                  p.sigur_employee_id, p.submission_id, p.org_department_id,
                  p.passport_series_number, p.passport_issue_date, p.birth_date, p.citizenship,
                  p.patent_number, p.patent_issue_date, p.patent_blank_number,
                  p.has_residence_permit, p.residence_permit_number,
                  p.snils, p.inn, p.kig, p.position,
                  EXISTS(SELECT 1 FROM contractor_pass_holders h
                          WHERE h.pass_id = p.id AND h.valid_until IS NULL) AS has_open_holder
             FROM contractor_passes p
            WHERE p.id = $1::uuid
            FOR UPDATE`,
          [passId],
        );
        const pass = passRes.rows[0];
        if (!pass) failWith({ http: 404, message: 'Пропуск не найден' });
        if (pass.status === 'revoked' || pass.status === 'in_pool') {
          failWith({ http: 409, message: 'Пропуск уже свободен или отозван' });
        }
        if (!pass.holder_name && !pass.has_open_holder) {
          failWith({ http: 409, message: 'У пропуска нет держателя — освобождать нечего' });
        }
        // Data-safety: активный/выданный пропуск без Sigur-профиля нельзя освободить
        // автоматически — доступ ушедшего гарантированно отрезать нечем, нужна ручная проверка.
        if ((pass.is_active || pass.status === 'applied') && pass.sigur_employee_id == null && !dryRun) {
          failWith({
            http: 409,
            message: 'У активного пропуска нет Sigur-профиля — освободить автоматически нельзя, нужна ручная проверка',
          });
        }

        // Sigur под локом: нейтрализуем профиль ушедшего («Пропуск N» + blocked).
        // Ошибка Sigur → откат всей транзакции (БД не тронута).
        if (!dryRun && pass.sigur_employee_id != null) {
          const connection = await sigurService.getBackgroundConnectionType();
          try {
            await updateSigurEmployee(
              pass.sigur_employee_id,
              { name: `Пропуск ${pass.pass_number}`, blocked: true },
              connection,
            );
          } catch (sigurError) {
            failWith({
              http: 502,
              message: `Не удалось заблокировать профиль в Sigur — пропуск не освобождён: ${sigurError instanceof Error ? sigurError.message : String(sigurError)}`,
            });
          }
        }

        // Снапшот документов уходящего держателя в историю и очистка всех документов
        // (паспорт, патент, ВНЖ, СНИЛС, ИНН, КиГ) — единый сброс, источник «Освободить».
        await resetPassDocuments(client, [passId], { userId: req.user.id, source: 'clear_holder' });

        // Сброс ФИО + параметров выдачи + статуса + sync-флагов.
        await client.query(
          `UPDATE contractor_passes
              SET status='assigned', approval_status='not_submitted',
                  holder_name=NULL, submission_id=NULL, is_active=false,
                  object_ids=NULL, access_point_names=NULL, expires_at=NULL,
                  sigur_sync_state='synced', sigur_sync_error=NULL, sigur_sync_attempts=0,
                  sigur_sync_updated_at=now(), updated_at=now()
            WHERE id=$1::uuid`,
          [passId],
        );

        // Закрыть открытую строку истории владельца (не DELETE — сохраняем историю).
        await client.query(
          `UPDATE contractor_pass_holders SET valid_until = now()
            WHERE pass_id = $1::uuid AND valid_until IS NULL`,
          [passId],
        );

        // Пропуск мог быть привязан к заявке — пересчитать её агрегатный статус.
        // UPDATE строго по pending/partially_applied: исторически approved-заявку не трогаем.
        if (pass.submission_id) {
          const agg = await client.query<{
            current: string; total: string; pending: string; approved: string; rejected: string;
          }>(
            `SELECT s.status AS current,
                    COUNT(p.*)::text                                                AS total,
                    COUNT(p.*) FILTER (WHERE p.approval_status = 'pending')::text   AS pending,
                    COUNT(p.*) FILTER (WHERE p.approval_status = 'approved')::text  AS approved,
                    COUNT(p.*) FILTER (WHERE p.approval_status = 'rejected')::text  AS rejected
               FROM contractor_submissions s
               LEFT JOIN contractor_passes p ON p.submission_id = s.id
              WHERE s.id = $1::uuid
              GROUP BY s.status`,
            [pass.submission_id],
          );
          const row = agg.rows[0];
          if (row) {
            const counts = {
              total: Number(row.total),
              pending: Number(row.pending),
              approved: Number(row.approved),
              rejected: Number(row.rejected),
            };
            const next = computeSubmissionStatus(row.current, counts);
            if (next !== row.current) {
              const stampReviewed = counts.pending === 0;
              await client.query(
                `UPDATE contractor_submissions
                    SET status = $1,
                        reviewed_by = $2::uuid,
                        reviewed_at = ${stampReviewed ? 'COALESCE(reviewed_at, now())' : 'reviewed_at'}
                  WHERE id = $3::uuid AND status IN ('pending', 'partially_applied')`,
                [next, req.user.id, pass.submission_id],
              );
            }
          }
        }

        return {
          pass_number: pass.pass_number,
          old_status: pass.status,
          old_holder_name: pass.holder_name,
          old_submission_id: pass.submission_id,
          sigur_employee_id: pass.sigur_employee_id,
        };
      });

      // Audit — только после успешного commit (по снапшоту из транзакции), чтобы не было
      // «успешного» лога при упавшем коммите.
      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.CONTRACTOR_PASS_HOLDER_CHANGED, {
        entityType: 'contractor_pass',
        entityId: passId,
        details: {
          cleared: true,
          pass_number: snapshot.pass_number,
          old_status: snapshot.old_status,
          old_holder_name: snapshot.old_holder_name,
          sigur_employee_id: snapshot.sigur_employee_id,
          old_submission_id: snapshot.old_submission_id,
        },
      });

      res.json({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: 'Некорректный идентификатор пропуска' });
        return;
      }
      const save = (error as { __save?: { http: number; message: string } }).__save;
      if (save) {
        res.status(save.http).json({ success: false, error: save.message });
        return;
      }
      console.error('Contractor clearPassHolder error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.clearPassHolder' } });
      res.status(500).json({ success: false, error: 'Не удалось освободить пропуск' });
    }
  },

  /**
   * POST /passes/:id/holder-name — исправить опечатку в ФИО держателя со вкладки
   * «Мониторинг». Body: { full_name, expected_updated_at }. У одобренного пропуска
   * то же имя уходит в «Управление кадрами» и в Sigur (contractor-pass-rename.service.ts).
   */
  async renamePassHolderAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!(await ensureContractorSectionAccess(req, res, 'edit'))) return;
      const passId = z.string().uuid().parse(req.params.id);
      const body = renameHolderBodySchema.parse(req.body ?? {});
      const canSeeBlacklistReason = await resolveEffectivePageAccess(req, '/admin/users', 'view');

      const data = await renamePassHolder({
        passId,
        newName: body.full_name,
        expectedUpdatedAt: body.expected_updated_at,
        userId: req.user.id,
        canSeeBlacklistReason,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers['user-agent'],
      });
      res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0]?.message ?? 'Некорректные данные' });
        return;
      }
      if (error instanceof RenameHolderError) {
        res.status(error.http).json({ success: false, error: error.message });
        return;
      }
      console.error('Contractor renamePassHolderAdmin error:', error);
      Sentry.captureException(error, { tags: { route: 'contractor.renamePassHolder' } });
      res.status(500).json({ success: false, error: 'Не удалось исправить ФИО' });
    }
  },
};
