import { query, queryOne, execute, type DbExecutor } from '../config/postgres.js';
import { runMaybeParallel } from '../utils/db-parallel.js';
import { invalidateTimekeeperScopeCache } from './timekeeper-scope.service.js';
import { getInternalPointsByWorkDate } from './skud-shared.service.js';
import type { IInternalPoints } from '../utils/accessPointZones.js';
import { settingsService } from './settings.service.js';
import { createCache } from '../utils/cache.js';
import { SKUD_OBJECT_MAPS_BUCKET, objectMapStorageService } from './object-map-storage.service.js';
import { minutesToHours } from './time-calculation/primitives.js';

/** SELECT через клиент транзакции, если он передан, иначе через пул (см. DbExecutor). */
async function travelRows<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T[]> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows;
  return query<T>(sql, params);
}

const BATCH_SIZE = 500;
const TRAVEL_SEGMENTS_CACHE_TTL_MS = 60_000;
const TRAVEL_LIMIT_REQUIRED_MESSAGE = 'Не задан единый лимит передвижения. Сохраните его в настройках СКУД.';
// Нижний порог «дороги»: переход между объектами короче этого — не дорога, а обычное
// перемещение/перерыв внутри дня (напр. в соседний офис за 2–3 мин). Такие гэпы не
// кредитуются как рабочее время и остаются в перерывах. Дорога = длительный промежуток.
const MIN_TRAVEL_GAP_MINUTES = 10;
const MAX_TRAVEL_OBJECT_MAP_FILE_SIZE = 10 * 1024 * 1024;
const TRAVEL_OBJECT_MAP_ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export type TravelSegmentStatus =
  | 'auto_approved'
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'needs_object'
  | 'needs_route';

export const TRAVEL_SEGMENT_STATUSES: TravelSegmentStatus[] = [
  'auto_approved',
  'pending',
  'approved',
  'rejected',
  'needs_object',
  'needs_route',
];

interface ITravelObjectRow {
  id: string;
  name: string;
  alt_name: string | null;
  is_active: boolean;
  map_storage_path: string | null;
  map_file_name: string | null;
  map_mime_type: string | null;
  map_file_size: number | null;
  map_uploaded_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ITravelObjectMappingRow {
  object_id: string;
  access_point_name: string;
}

interface ITravelObjectMapPointRow {
  object_id: string;
  access_point_name: string;
  x_ratio: number;
  y_ratio: number;
  created_at: string;
  updated_at: string;
}

export interface ITravelRouteRow {
  id: string;
  from_object_id: string;
  to_object_id: string;
  travel_minutes: number;
  credit_multiplier: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface ITravelSegmentRow {
  id: string;
  employee_id: number;
  work_date: string;
  from_object_id: string | null;
  to_object_id: string | null;
  from_access_point_name: string | null;
  to_access_point_name: string | null;
  exit_time: string;
  entry_time: string;
  actual_minutes: number;
  norm_minutes: number | null;
  max_credit_minutes: number | null;
  credited_minutes: number;
  delay_minutes: number;
  status: TravelSegmentStatus;
  approved_by: string | null;
  approved_at: string | null;
  approval_comment: string | null;
  created_at: string;
  updated_at: string;
}

interface ITravelEmployeeRow {
  id: number;
  full_name: string;
  org_department_id: string | null;
  position_id: string | null;
}

interface ITravelDepartmentRow {
  id: string;
  name: string;
}

interface ITravelEventRow {
  employee_id: number;
  event_date: string;
  event_time: string;
  access_point: string | null;
  direction: string | null;
}

export interface ITravelObject {
  id: string;
  name: string;
  /** Альтернативное (внутреннее) обозначение объекта для связи с внешним учётом. */
  alt_name: string | null;
  is_active: boolean;
  access_points: string[];
  has_map: boolean;
  mapped_points_count: number;
  created_at: string;
  updated_at: string;
}

export interface ITravelObjectMapPoint {
  access_point_name: string;
  x_ratio: number;
  y_ratio: number;
}

export interface ITravelObjectMap {
  object_id: string;
  storage_path: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  uploaded_at: string;
  image_url: string;
  points: ITravelObjectMapPoint[];
}

export interface IAccessPointMapView {
  object_id: string;
  object_name: string;
  access_point_name: string;
  image_url: string;
  x_ratio: number;
  y_ratio: number;
}

export interface ITravelRoute {
  id: string;
  from_object_id: string;
  from_object_name: string | null;
  to_object_id: string;
  to_object_name: string | null;
  travel_minutes: number;
  credit_multiplier: number;
  max_credit_minutes: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ITravelSegmentListItem {
  id: string;
  employee_id: number;
  employee_name: string;
  department_id: string | null;
  department_name: string | null;
  work_date: string;
  from_object_id: string | null;
  from_object_name: string | null;
  to_object_id: string | null;
  to_object_name: string | null;
  from_access_point_name: string | null;
  to_access_point_name: string | null;
  exit_time: string;
  entry_time: string;
  actual_minutes: number;
  norm_minutes: number | null;
  max_credit_minutes: number | null;
  credited_minutes: number;
  delay_minutes: number;
  status: TravelSegmentStatus;
  approved_by: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  approval_comment: string | null;
  created_at: string;
  updated_at: string;
}

export interface ITravelDaySummary {
  creditedMinutes: number;
  delayMinutes: number;
  segmentsCount: number;
  problematicSegmentsCount: number;
  pendingSegmentsCount: number;
  objectProblemSegmentsCount: number;
}

interface ICalculatedTravelSegment {
  employee_id: number;
  work_date: string;
  from_object_id: string | null;
  to_object_id: string | null;
  from_access_point_name: string | null;
  to_access_point_name: string | null;
  exit_time: string;
  entry_time: string;
  actual_minutes: number;
  norm_minutes: number | null;
  max_credit_minutes: number | null;
  credited_minutes: number;
  delay_minutes: number;
  status: TravelSegmentStatus;
  approved_by: string | null;
  approved_at: string | null;
  approval_comment: string | null;
}

interface ITravelScopeParams {
  month: string;
  departmentId?: string | null;
  employeeId?: number | null;
}

interface IRebuildTravelParams {
  employeeIds: number[];
  startDate: string;
  endDate: string;
  // Клиент транзакции для материализации версии табеля. Прокидывается в чтение
  // ФАКТОВ (события СКУД, сохранённые сегменты). Справочники — внутренние точки
  // доступа, маппинг «точка → объект», лимит «Дороги» — читаются как обычно:
  // они меняются редко и уже живут за in-memory кэшем с TTL, так что передача
  // клиента им ничего не дала бы.
  exec?: DbExecutor;
}

interface ITravelFeatureErrorCandidate {
  code?: string;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

const TRAVEL_BASE_SCHEMA_HINT = [
  'skud_objects',
  'skud_object_access_points',
  'skud_object_routes',
  'skud_travel_segments',
];

const TRAVEL_OBJECT_MAP_SCHEMA_HINT = [
  'skud_object_map_points',
  'map_storage_path',
  'map_file_name',
  'map_mime_type',
  'map_file_size',
  'map_uploaded_at',
];

const getTravelFeatureErrorCandidate = (error: unknown): ITravelFeatureErrorCandidate | null => {
  if (!error || typeof error !== 'object') return null;
  return error as ITravelFeatureErrorCandidate;
};

const buildTravelFeatureErrorText = (candidate: ITravelFeatureErrorCandidate): string => (
  [candidate.message, candidate.details, candidate.hint]
    .filter((value): value is string => !!value)
    .join(' ')
    .toLowerCase()
);

const isMissingTravelObjectMapsSchemaError = (error: unknown): boolean => {
  const candidate = getTravelFeatureErrorCandidate(error);
  if (!candidate) return false;
  const errorText = buildTravelFeatureErrorText(candidate);

  return TRAVEL_OBJECT_MAP_SCHEMA_HINT.some(fragment => errorText.includes(fragment));
};

const isMissingTableError = (error: unknown): boolean => {
  const candidate = getTravelFeatureErrorCandidate(error);
  if (!candidate) return false;
  if (isMissingTravelObjectMapsSchemaError(error)) return false;

  const errorText = buildTravelFeatureErrorText(candidate);

  return TRAVEL_BASE_SCHEMA_HINT.some(fragment => errorText.includes(fragment))
    || candidate.code === '42P01'
    || candidate.code === 'PGRST205'
    || errorText.includes('does not exist')
    || errorText.includes('schema cache')
    || false;
};

export const formatTravelFeatureError = (error: unknown): Error => {
  if (isMissingTravelObjectMapsSchemaError(error)) {
    return new Error(
      'Карты объектов СКУД не видны через API. '
      + 'Примените миграцию 026_skud_object_maps.sql в текущую базу.',
    );
  }
  if (isMissingTableError(error)) {
    return new Error(
      'Таблицы передвижений не видны через API. '
      + 'Примените миграцию 013_skud_travel_segments.sql в текущую базу.',
    );
  }
  if (error instanceof Error) return error;

  const candidate = getTravelFeatureErrorCandidate(error);
  if (candidate?.message) {
    const details = [candidate.details, candidate.hint]
      .filter((value): value is string => !!value)
      .join(' ');

    return new Error(details ? `${candidate.message} ${details}` : candidate.message);
  }

  return new Error('Ошибка работы с передвижениями');
};

const isMissingTravelLimitError = (error: unknown): boolean => (
  error instanceof Error && error.message === TRAVEL_LIMIT_REQUIRED_MESSAGE
);

const loadConfiguredTravelLimitMinutes = async (): Promise<number> => {
  const config = await settingsService.getSkudTravelConfig();
  if (config.limitMinutes == null) {
    throw new Error(TRAVEL_LIMIT_REQUIRED_MESSAGE);
  }
  return config.limitMinutes;
};

const toMonthRange = (month: string): { startDate: string; endDate: string } => {
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const mon = Number(monthStr);
  const days = new Date(year, mon, 0).getDate();
  return {
    startDate: `${month}-01`,
    endDate: `${month}-${String(days).padStart(2, '0')}`,
  };
};

const normalizeAccessPoint = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const normalized = value.trim();
  return normalized || null;
};

const normalizeTravelObjectMapPath = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const normalized = value.trim().replace(/^\/+/, '');
  return normalized || null;
};

const normalizeRatio = (value: number): number => (
  Math.min(1, Math.max(0, Math.round(value * 1_000_000) / 1_000_000))
);

const sortTravelObjectMapPoints = (points: ITravelObjectMapPoint[]): ITravelObjectMapPoint[] => (
  [...points].sort((left, right) => left.access_point_name.localeCompare(right.access_point_name, 'ru'))
);

const ensureTravelObjectMapFileMeta = ({
  fileName,
  contentType,
  fileSize,
}: {
  fileName: string;
  contentType: string;
  fileSize: number;
}): void => {
  if (!fileName.trim()) {
    throw new Error('Укажите имя файла карты');
  }

  if (!TRAVEL_OBJECT_MAP_ALLOWED_MIME_TYPES.has(contentType)) {
    throw new Error('Допустимы только PNG, JPG/JPEG и WEBP изображения');
  }

  if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_TRAVEL_OBJECT_MAP_FILE_SIZE) {
    throw new Error(`Размер изображения должен быть от 1 байта до ${MAX_TRAVEL_OBJECT_MAP_FILE_SIZE} байт`);
  }
};

const dayKey = (employeeId: number, workDate: string): string => `${employeeId}_${workDate}`;
const segmentKey = ({
  employee_id,
  work_date,
  exit_time,
  entry_time,
  from_access_point_name,
  to_access_point_name,
}: Pick<ICalculatedTravelSegment, 'employee_id' | 'work_date' | 'exit_time' | 'entry_time' | 'from_access_point_name' | 'to_access_point_name'>): string => (
  [
    employee_id,
    work_date,
    exit_time,
    entry_time,
    from_access_point_name || '',
    to_access_point_name || '',
  ].join('__')
);

const timeToMinutes = (value: string): number => {
  const [hours = 0, minutes = 0, seconds = 0] = value.split(':').map(Number);
  return hours * 60 + minutes + Math.floor(seconds / 60);
};

const dedupeAccessPoints = (accessPoints: string[]): string[] => {
  const unique = new Set<string>();
  for (const point of accessPoints) {
    const normalized = normalizeAccessPoint(point);
    if (normalized) unique.add(normalized);
  }
  return [...unique].sort((a, b) => a.localeCompare(b, 'ru'));
};

const travelSegmentsCache = createCache<{ data: ITravelSegmentListItem[] }>({
  ttlMs: TRAVEL_SEGMENTS_CACHE_TTL_MS,
  max: 100,
});

const travelSegmentsInFlight = new Map<string, Promise<ITravelSegmentListItem[]>>();

const buildTravelSegmentsCacheKey = ({
  month,
  departmentId,
  employeeId,
  status,
}: ITravelScopeParams & { status?: TravelSegmentStatus | 'problem' }): string => (
  [
    month,
    departmentId || 'all-departments',
    employeeId || 'all-employees',
    status || 'all-statuses',
  ].join('|')
);

export const invalidateTravelSegmentsCache = (): void => {
  travelSegmentsCache.clear();
  travelSegmentsInFlight.clear();
};

const TRAVEL_OBJECT_COLUMNS = 'id, name, alt_name, is_active, map_storage_path, map_file_name, map_mime_type, map_file_size, map_uploaded_at, created_at, updated_at';
const TRAVEL_SEGMENT_COLUMNS = 'id, employee_id, work_date, from_object_id, to_object_id, from_access_point_name, to_access_point_name, exit_time, entry_time, actual_minutes, norm_minutes, max_credit_minutes, credited_minutes, delay_minutes, status, approved_by, approved_at, approval_comment, created_at, updated_at';

export const fetchTravelObjectsRaw = async (): Promise<ITravelObjectRow[]> => {
  try {
    return await query<ITravelObjectRow>(
      `SELECT ${TRAVEL_OBJECT_COLUMNS} FROM skud_objects ORDER BY name`,
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchTravelMappingsRaw = async (): Promise<ITravelObjectMappingRow[]> => {
  try {
    return await query<ITravelObjectMappingRow>(
      'SELECT object_id, access_point_name FROM skud_object_access_points',
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchTravelObjectByIdRaw = async (objectId: string): Promise<ITravelObjectRow | null> => {
  try {
    return await queryOne<ITravelObjectRow>(
      `SELECT ${TRAVEL_OBJECT_COLUMNS} FROM skud_objects WHERE id = $1`,
      [objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchTravelObjectMapPointsRaw = async (objectId?: string): Promise<ITravelObjectMapPointRow[]> => {
  try {
    if (objectId) {
      return await query<ITravelObjectMapPointRow>(
        `SELECT object_id, access_point_name, x_ratio, y_ratio, created_at, updated_at
         FROM skud_object_map_points WHERE object_id = $1`,
        [objectId],
      );
    }
    return await query<ITravelObjectMapPointRow>(
      `SELECT object_id, access_point_name, x_ratio, y_ratio, created_at, updated_at
       FROM skud_object_map_points`,
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchEmployeeScope = async ({
  departmentId,
  employeeId,
}: {
  departmentId?: string | null;
  employeeId?: number | null;
}): Promise<ITravelEmployeeRow[]> => {
  const conditions: string[] = ["employment_status = 'active'", 'is_archived = false'];
  const params: unknown[] = [];
  if (departmentId) {
    params.push(departmentId);
    conditions.push(`org_department_id = $${params.length}`);
  }
  if (employeeId) {
    params.push(employeeId);
    conditions.push(`id = $${params.length}`);
  }
  return query<ITravelEmployeeRow>(
    `SELECT id, full_name, org_department_id, position_id FROM employees
     WHERE ${conditions.join(' AND ')}
     ORDER BY full_name`,
    params,
  );
};

const fetchDepartmentsMap = async (departmentIds: string[]): Promise<Map<string, string>> => {
  const uniqueIds = [...new Set(departmentIds.filter(Boolean))];
  if (uniqueIds.length === 0) return new Map();

  const data = await query<ITravelDepartmentRow>(
    'SELECT id, name FROM org_departments WHERE id = ANY($1::uuid[])',
    [uniqueIds],
  );

  const result = new Map<string, string>();
  for (const row of data || []) {
    result.set(row.id, row.name);
  }
  return result;
};

const fetchEmployeeRowsByIds = async (employeeIds: number[]): Promise<ITravelEmployeeRow[]> => {
  if (employeeIds.length === 0) return [];
  try {
    return await query<ITravelEmployeeRow>(
      'SELECT id, full_name, org_department_id, position_id FROM employees WHERE id = ANY($1::bigint[])',
      [employeeIds],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchApproverNames = async (userIds: string[]): Promise<Map<string, string>> => {
  if (userIds.length === 0) return new Map();
  try {
    const data = await query<{ id: string; full_name: string | null }>(
      'SELECT id, full_name FROM user_profiles WHERE id = ANY($1::uuid[])',
      [userIds],
    );
    const result = new Map<string, string>();
    for (const row of data || []) {
      if (row.full_name) result.set(row.id, row.full_name);
    }
    return result;
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const fetchEventsForEmployees = async ({
  employeeIds,
  startDate,
  endDate,
  exec,
}: IRebuildTravelParams): Promise<ITravelEventRow[]> => {
  if (employeeIds.length === 0) return [];

  const events: ITravelEventRow[] = [];
  for (let index = 0; index < employeeIds.length; index += BATCH_SIZE) {
    const batch = employeeIds.slice(index, index + BATCH_SIZE);
    const data = await travelRows<ITravelEventRow>(
      exec,
      `SELECT employee_id, event_date, event_time, access_point, direction FROM skud_events
       WHERE employee_id = ANY($1::bigint[]) AND event_date >= $2 AND event_date <= $3
       ORDER BY employee_id ASC, event_date ASC, event_time ASC`,
      [batch, startDate, endDate],
    );
    events.push(...data);
  }

  return events;
};

const fetchStoredTravelSegments = async ({
  employeeIds,
  startDate,
  endDate,
  status,
}: IRebuildTravelParams & { status?: TravelSegmentStatus | 'problem' }): Promise<ITravelSegmentRow[]> => {
  if (employeeIds.length === 0) return [];

  const segments: ITravelSegmentRow[] = [];
  for (let index = 0; index < employeeIds.length; index += BATCH_SIZE) {
    const batch = employeeIds.slice(index, index + BATCH_SIZE);
    const conditions: string[] = [
      'employee_id = ANY($1::bigint[])',
      'work_date >= $2',
      'work_date <= $3',
    ];
    const params: unknown[] = [batch, startDate, endDate];
    if (status && status !== 'problem') {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    try {
      const data = await query<ITravelSegmentRow>(
        `SELECT ${TRAVEL_SEGMENT_COLUMNS} FROM skud_travel_segments
         WHERE ${conditions.join(' AND ')}
         ORDER BY work_date DESC, exit_time ASC, employee_id ASC`,
        params,
      );
      segments.push(...data);
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  if (status === 'problem') {
    return segments
      .filter(segment => segment.status !== 'auto_approved')
      .sort((left, right) => {
        const byDate = right.work_date.localeCompare(left.work_date);
        if (byDate !== 0) return byDate;

        const byExit = left.exit_time.localeCompare(right.exit_time);
        if (byExit !== 0) return byExit;

        return left.employee_id - right.employee_id;
      });
  }

  return segments.sort((left, right) => {
    const byDate = right.work_date.localeCompare(left.work_date);
    if (byDate !== 0) return byDate;

    const byExit = left.exit_time.localeCompare(right.exit_time);
    if (byExit !== 0) return byExit;

    return left.employee_id - right.employee_id;
  });
};

const buildTravelSegments = ({
  events,
  internalPoints,
  accessPointToObjectId,
  limitMinutes,
}: {
  events: ITravelEventRow[];
  internalPoints: IInternalPoints;
  accessPointToObjectId: Map<string, string>;
  limitMinutes: number;
}): ICalculatedTravelSegment[] => {
  const grouped = new Map<string, ITravelEventRow[]>();

  for (const event of events) {
    const key = dayKey(event.employee_id, event.event_date);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(event);
  }

  const segments: ICalculatedTravelSegment[] = [];

  for (const dayEvents of grouped.values()) {
    dayEvents.sort((left, right) => left.event_time.localeCompare(right.event_time));

    let pendingExits: ITravelEventRow[] = [];

    for (const event of dayEvents) {
      if (event.direction === 'exit') {
        const exitAccessPoint = normalizeAccessPoint(event.access_point);
        if (!exitAccessPoint) continue;
        if (internalPoints.has(exitAccessPoint, event.event_date)) continue;
        pendingExits.push(event);
        continue;
      }

      if (event.direction !== 'entry') continue;

      const toAccessPoint = normalizeAccessPoint(event.access_point);
      if (!toAccessPoint) continue;
      if (internalPoints.has(toAccessPoint, event.event_date)) continue;

      const toObjectId = accessPointToObjectId.get(toAccessPoint) || null;

      let matchedIndex = -1;
      for (let k = pendingExits.length - 1; k >= 0; k -= 1) {
        const candidate = pendingExits[k];
        const candAccessPoint = normalizeAccessPoint(candidate.access_point);
        if (!candAccessPoint) continue;
        const candObjectId = accessPointToObjectId.get(candAccessPoint) || null;
        if (candObjectId && toObjectId && candObjectId === toObjectId) continue;
        matchedIndex = k;
        break;
      }

      if (matchedIndex < 0) {
        pendingExits = [];
        continue;
      }

      const fromEvent = pendingExits[matchedIndex];
      const fromAccessPoint = normalizeAccessPoint(fromEvent.access_point)!;
      const fromObjectId = accessPointToObjectId.get(fromAccessPoint) || null;
      const toEvent = event;

      pendingExits = [];

      const actualMinutes = timeToMinutes(toEvent.event_time) - timeToMinutes(fromEvent.event_time);
      if (actualMinutes <= 0) continue;
      // Короткий переход (≤ порога) — не дорога: оставляем гэп обычным перерывом, сегмент не создаём.
      if (actualMinutes <= MIN_TRAVEL_GAP_MINUTES) continue;

      let status: TravelSegmentStatus;
      let normMinutes: number | null = null;
      let maxCreditMinutes: number | null = null;
      let creditedMinutes = 0;
      let delayMinutes = 0;

      if (!fromObjectId || !toObjectId) {
        status = 'needs_object';
      } else {
        normMinutes = limitMinutes;
        maxCreditMinutes = limitMinutes;
        delayMinutes = Math.max(actualMinutes - limitMinutes, 0);
        if (delayMinutes > 0) {
          status = 'pending';
          creditedMinutes = limitMinutes;
        } else {
          status = 'auto_approved';
          creditedMinutes = actualMinutes;
        }
      }

      segments.push({
        employee_id: fromEvent.employee_id,
        work_date: fromEvent.event_date,
        from_object_id: fromObjectId,
        to_object_id: toObjectId,
        from_access_point_name: fromAccessPoint,
        to_access_point_name: toAccessPoint,
        exit_time: fromEvent.event_time,
        entry_time: toEvent.event_time,
        actual_minutes: actualMinutes,
        norm_minutes: normMinutes,
        max_credit_minutes: maxCreditMinutes,
        credited_minutes: creditedMinutes,
        delay_minutes: delayMinutes,
        status,
        approved_by: null,
        approved_at: null,
        approval_comment: null,
      });
    }
  }

  return segments;
};

const fetchExistingDecidedSegments = async ({
  employeeIds,
  startDate,
  endDate,
  exec,
}: IRebuildTravelParams): Promise<ITravelSegmentRow[]> => {
  if (employeeIds.length === 0) return [];

  const rows: ITravelSegmentRow[] = [];
  for (let index = 0; index < employeeIds.length; index += BATCH_SIZE) {
    const batch = employeeIds.slice(index, index + BATCH_SIZE);
    try {
      const data = await travelRows<ITravelSegmentRow>(
        exec,
        `SELECT ${TRAVEL_SEGMENT_COLUMNS} FROM skud_travel_segments
         WHERE employee_id = ANY($1::bigint[])
           AND work_date >= $2 AND work_date <= $3
           AND status = ANY($4::text[])`,
        [batch, startDate, endDate, ['approved', 'rejected']],
      );
      rows.push(...data);
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }
  return rows;
};

const mergeDecidedIntoSegments = (
  segments: ICalculatedTravelSegment[],
  decided: ITravelSegmentRow[],
): void => {
  if (decided.length === 0) return;

  const decidedByKey = new Map<string, ITravelSegmentRow>();
  for (const row of decided) {
    decidedByKey.set(segmentKey(row), row);
  }

  for (const segment of segments) {
    const existing = decidedByKey.get(segmentKey(segment));
    if (!existing) continue;

    if (existing.status === 'approved') {
      segment.status = 'approved';
      segment.credited_minutes = segment.actual_minutes;
    } else if (existing.status === 'rejected') {
      segment.status = 'rejected';
      segment.credited_minutes = segment.norm_minutes ?? 0;
    }

    segment.approved_by = existing.approved_by;
    segment.approved_at = existing.approved_at;
    segment.approval_comment = existing.approval_comment;
  }
};

const TRAVEL_SEGMENT_INSERT_COLUMNS = [
  'employee_id',
  'work_date',
  'from_object_id',
  'to_object_id',
  'from_access_point_name',
  'to_access_point_name',
  'exit_time',
  'entry_time',
  'actual_minutes',
  'norm_minutes',
  'max_credit_minutes',
  'credited_minutes',
  'delay_minutes',
  'status',
  'approved_by',
  'approved_at',
  'approval_comment',
  'updated_at',
] as const;

const syncSegmentsToDatabase = async ({
  employeeIds,
  startDate,
  endDate,
  segments,
}: IRebuildTravelParams & { segments: ICalculatedTravelSegment[] }): Promise<string> => {
  for (let index = 0; index < employeeIds.length; index += BATCH_SIZE) {
    const batch = employeeIds.slice(index, index + BATCH_SIZE);
    try {
      await execute(
        `DELETE FROM skud_travel_segments
         WHERE employee_id = ANY($1::bigint[]) AND work_date >= $2 AND work_date <= $3`,
        [batch, startDate, endDate],
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  const syncedAt = new Date().toISOString();
  if (segments.length === 0) return syncedAt;

  for (let index = 0; index < segments.length; index += BATCH_SIZE) {
    const batch = segments.slice(index, index + BATCH_SIZE);
    const params: unknown[] = [];
    const valueGroups: string[] = [];
    for (const segment of batch) {
      const row: Record<string, unknown> = { ...segment, updated_at: syncedAt };
      const placeholders: string[] = [];
      for (const col of TRAVEL_SEGMENT_INSERT_COLUMNS) {
        params.push(row[col]);
        placeholders.push(`$${params.length}`);
      }
      valueGroups.push(`(${placeholders.join(', ')})`);
    }
    const updateAssignments = TRAVEL_SEGMENT_INSERT_COLUMNS
      .filter(c => c !== 'employee_id' && c !== 'work_date' && c !== 'exit_time'
        && c !== 'entry_time' && c !== 'from_access_point_name' && c !== 'to_access_point_name')
      .map(col => `${col} = EXCLUDED.${col}`)
      .join(', ');

    try {
      await execute(
        `INSERT INTO skud_travel_segments (${TRAVEL_SEGMENT_INSERT_COLUMNS.join(', ')})
         VALUES ${valueGroups.join(', ')}
         ON CONFLICT (employee_id, work_date, exit_time, entry_time, from_access_point_name, to_access_point_name)
         DO UPDATE SET ${updateAssignments}`,
        params,
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  return syncedAt;
};

const summarizeSegmentsByDay = (segments: ICalculatedTravelSegment[]): Map<string, ITravelDaySummary> => {
  const summary = new Map<string, ITravelDaySummary>();

  for (const segment of segments) {
    const key = dayKey(segment.employee_id, segment.work_date);
    const current = summary.get(key) || {
      creditedMinutes: 0,
      delayMinutes: 0,
      segmentsCount: 0,
      problematicSegmentsCount: 0,
      pendingSegmentsCount: 0,
      objectProblemSegmentsCount: 0,
    };

    current.creditedMinutes += segment.credited_minutes;
    current.delayMinutes += segment.delay_minutes;
    current.segmentsCount += 1;
    if (segment.status !== 'auto_approved' && segment.status !== 'approved') {
      current.problematicSegmentsCount += 1;
    }
    if (segment.status === 'pending') current.pendingSegmentsCount += 1;
    if (segment.status === 'needs_object') current.objectProblemSegmentsCount += 1;
    summary.set(key, current);
  }

  return summary;
};

export const calculateAndSyncTravelSegments = async ({
  employeeIds,
  startDate,
  endDate,
  persist = true,
  exec,
}: IRebuildTravelParams & { persist?: boolean }): Promise<{
  segments: ICalculatedTravelSegment[];
  summaryByDay: Map<string, ITravelDaySummary>;
  syncedAt: string;
}> => {
  if (employeeIds.length === 0) {
    return { segments: [], summaryByDay: new Map(), syncedAt: new Date().toISOString() };
  }

  const travelLimitMinutes = await loadConfiguredTravelLimitMinutes();

  const [internalPoints, mappings, events, decidedSegments] = await runMaybeParallel(
    exec,
    () => getInternalPointsByWorkDate(),
    () => fetchTravelMappingsRaw(),
    () => fetchEventsForEmployees({ employeeIds, startDate, endDate, exec }),
    () => fetchExistingDecidedSegments({ employeeIds, startDate, endDate, exec }),
  );

  const accessPointToObjectId = new Map<string, string>();
  for (const row of mappings) {
    const normalized = normalizeAccessPoint(row.access_point_name);
    if (normalized) accessPointToObjectId.set(normalized, row.object_id);
  }

  const segments = buildTravelSegments({
    events,
    internalPoints,
    accessPointToObjectId,
    limitMinutes: travelLimitMinutes,
  });

  mergeDecidedIntoSegments(segments, decidedSegments);

  // Сводка считается из segments в памяти; запись в skud_travel_segments — побочный
  // эффект (кэш для модуля «Дорога»). Для read-only экспортов persist=false: пропускаем
  // тяжёлый DELETE+INSERT по тысячам сегментов (на больших выборках это и был таймаут).
  const syncedAt = persist
    ? await syncSegmentsToDatabase({ employeeIds, startDate, endDate, segments })
    : new Date().toISOString();

  return {
    segments,
    summaryByDay: summarizeSegmentsByDay(segments),
    syncedAt,
  };
};

export const listTravelObjects = async (): Promise<ITravelObject[]> => {
  const [objects, mappings, mapPoints] = await Promise.all([
    fetchTravelObjectsRaw(),
    fetchTravelMappingsRaw(),
    fetchTravelObjectMapPointsRaw(),
  ]);

  const byObjectId = new Map<string, string[]>();
  for (const mapping of mappings) {
    const normalized = normalizeAccessPoint(mapping.access_point_name);
    if (!normalized) continue;
    if (!byObjectId.has(mapping.object_id)) byObjectId.set(mapping.object_id, []);
    byObjectId.get(mapping.object_id)!.push(normalized);
  }

  const mapPointCountByObjectId = new Map<string, number>();
  for (const point of mapPoints) {
    mapPointCountByObjectId.set(point.object_id, (mapPointCountByObjectId.get(point.object_id) || 0) + 1);
  }

  return objects.map(object => ({
    ...object,
    access_points: (byObjectId.get(object.id) || []).sort((left, right) => left.localeCompare(right, 'ru')),
    has_map: !!normalizeTravelObjectMapPath(object.map_storage_path),
    mapped_points_count: mapPointCountByObjectId.get(object.id) || 0,
  }));
};

export const createTravelObject = async (name: string): Promise<ITravelObject> => {
  const normalizedName = name.trim();
  let object: ITravelObjectRow;
  try {
    const inserted = await queryOne<ITravelObjectRow>(
      `INSERT INTO skud_objects (name, is_active) VALUES ($1, true)
       RETURNING ${TRAVEL_OBJECT_COLUMNS}`,
      [normalizedName],
    );
    if (!inserted) throw new Error('Не удалось создать объект');
    object = inserted;
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  invalidateTravelSegmentsCache();
  return {
    ...object,
    access_points: [],
    has_map: false,
    mapped_points_count: 0,
  };
};

export const updateTravelObject = async ({
  objectId,
  name,
  altName,
  accessPoints,
}: {
  objectId: string;
  name: string;
  altName?: string | null;
  accessPoints: string[];
}): Promise<ITravelObject> => {
  try {
  const currentMappings = await fetchTravelMappingsRaw();
  const normalizedName = name.trim();
  const normalizedAccessPoints = dedupeAccessPoints(accessPoints);
  // altName: undefined → не трогаем поле, null/'' → очищаем (NULL в БД), строка → trim.
  const normalizedAltName: string | null | undefined = altName === undefined
    ? undefined
    : altName == null || altName.trim() === ''
      ? null
      : altName.trim();
  const updatedAt = new Date().toISOString();

  try {
    if (normalizedAltName === undefined) {
      await execute(
        'UPDATE skud_objects SET name = $1, updated_at = $2 WHERE id = $3',
        [normalizedName, updatedAt, objectId],
      );
    } else {
      await execute(
        'UPDATE skud_objects SET name = $1, alt_name = $2, updated_at = $3 WHERE id = $4',
        [normalizedName, normalizedAltName, updatedAt, objectId],
      );
    }
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (normalizedAccessPoints.length > 0) {
    try {
      await execute(
        `DELETE FROM skud_object_access_points
         WHERE access_point_name = ANY($1::text[]) AND object_id <> $2`,
        [normalizedAccessPoints, objectId],
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }

    try {
      await execute(
        `DELETE FROM skud_object_map_points
         WHERE access_point_name = ANY($1::text[]) AND object_id <> $2`,
        [normalizedAccessPoints, objectId],
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  const currentOwnAccessPoints = currentMappings
    .filter(mapping => mapping.object_id === objectId)
    .map(mapping => normalizeAccessPoint(mapping.access_point_name))
    .filter((value): value is string => !!value);
  const removedAccessPoints = currentOwnAccessPoints.filter(accessPoint => !normalizedAccessPoints.includes(accessPoint));

  try {
    await execute(
      'DELETE FROM skud_object_access_points WHERE object_id = $1',
      [objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (normalizedAccessPoints.length > 0) {
    const params: unknown[] = [];
    const groups: string[] = [];
    for (const accessPointName of normalizedAccessPoints) {
      params.push(objectId);
      params.push(accessPointName);
      groups.push(`($${params.length - 1}, $${params.length})`);
    }
    try {
      await execute(
        `INSERT INTO skud_object_access_points (object_id, access_point_name) VALUES ${groups.join(', ')}`,
        params,
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  if (removedAccessPoints.length > 0) {
    try {
      await execute(
        `DELETE FROM skud_object_map_points
         WHERE object_id = $1 AND access_point_name = ANY($2::text[])`,
        [objectId, removedAccessPoints],
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  const objects = await listTravelObjects();
  const updated = objects.find(object => object.id === objectId);
  if (!updated) throw new Error('Объект не найден после сохранения');
  invalidateTravelSegmentsCache();
  return updated;
  } finally {
    // Маппинг точек доступа — вход событийной ветки скоупа табельщицы.
    // Сброс в finally: правка могла примениться частично и всё равно менять состав.
    invalidateTimekeeperScopeCache();
  }
};

/**
 * Что в KPI-контуре мешает удалить объект. Пустой массив — удалять можно.
 *
 * Проверка выполняется ДО любых побочных эффектов: FK на объект стоят RESTRICT,
 * и без неё удаление файла карты успевало пройти, а DELETE строки падал — объект
 * оставался в БД уже без карты, безвозвратно.
 */
const findKpiBlockers = async (objectId: string): Promise<string[]> => {
  const row = await queryOne<{
    contracts: number; ks2: number; ks6: number; assignments: number; plans: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM object_contracts       WHERE skud_object_id = $1) AS contracts,
       (SELECT count(*)::int FROM object_ks2_entries     WHERE skud_object_id = $1) AS ks2,
       (SELECT count(*)::int FROM object_ks6_entries     WHERE skud_object_id = $1) AS ks6,
       (SELECT count(*)::int FROM object_kpi_assignments WHERE skud_object_id = $1) AS assignments,
       (SELECT count(*)::int FROM object_kpi_month_plans WHERE skud_object_id = $1) AS plans`,
    [objectId],
  );
  if (!row) return [];

  const blockers: string[] = [];
  if (row.contracts > 0) blockers.push('договор');
  if (row.ks2 > 0) blockers.push('акты КС-2');
  if (row.ks6 > 0) blockers.push('записи КС-6');
  if (row.assignments > 0) blockers.push('закрепления руководителей');
  if (row.plans > 0) blockers.push('зафиксированные планы');
  return blockers;
};

export const deleteTravelObject = async (objectId: string): Promise<void> => {
  const currentObject = await fetchTravelObjectByIdRaw(objectId);
  if (!currentObject) throw new Error('Объект не найден');

  const blockers = await findKpiBlockers(objectId);
  if (blockers.length > 0) {
    throw Object.assign(
      new Error(`Объект участвует в KPI (${blockers.join(', ')}) — удаление запрещено, архивируйте его`),
      { __save: { http: 409, code: 'object_has_kpi_data', message:
        `Объект участвует в KPI (${blockers.join(', ')}) — удаление запрещено, архивируйте его` } },
    );
  }

  // Место нарушения в удержаниях (миграция 383, FK RESTRICT): понятный ответ вместо ошибки FK.
  const deductionRefs = await queryOne<{ count: string }>(
    'SELECT count(*)::text AS count FROM staff_deductions WHERE violation_object_id = $1',
    [objectId],
  );
  if (Number(deductionRefs?.count ?? 0) > 0) {
    const message = 'Объект указан местом нарушения в удержаниях (в т.ч. удалённых) — удаление запрещено, архивируйте его';
    throw Object.assign(new Error(message), { __save: { http: 409, code: 'object_in_deductions', message } });
  }

  // Порядок изменён: сначала строка БД, потом файл. Файл-сирота безобиден,
  // потерянная карта при упавшем DELETE — нет.
  try {
    await execute('DELETE FROM skud_objects WHERE id = $1', [objectId]);
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  const currentStoragePath = normalizeTravelObjectMapPath(currentObject.map_storage_path);
  if (currentStoragePath) {
    await objectMapStorageService.removeObject(SKUD_OBJECT_MAPS_BUCKET, currentStoragePath);
  }

  invalidateTravelSegmentsCache();
};

const toTravelObjectMapPoints = (rows: ITravelObjectMapPointRow[]): ITravelObjectMapPoint[] => sortTravelObjectMapPoints(
  rows
    .map(row => ({
      access_point_name: row.access_point_name.trim(),
      x_ratio: Number(row.x_ratio),
      y_ratio: Number(row.y_ratio),
    }))
    .filter(point => !!point.access_point_name),
);

export const getTravelObjectMap = async (objectId: string): Promise<ITravelObjectMap | null> => {
  const object = await fetchTravelObjectByIdRaw(objectId);
  if (!object) {
    throw new Error('Объект не найден');
  }

  const storagePath = normalizeTravelObjectMapPath(object.map_storage_path);
  if (!storagePath || !object.map_file_name || !object.map_mime_type || object.map_file_size == null || !object.map_uploaded_at) {
    return null;
  }

  const [points, imageUrl] = await Promise.all([
    fetchTravelObjectMapPointsRaw(objectId),
    objectMapStorageService.createSignedDownloadUrl(SKUD_OBJECT_MAPS_BUCKET, storagePath),
  ]);

  return {
    object_id: object.id,
    storage_path: storagePath,
    file_name: object.map_file_name,
    mime_type: object.map_mime_type,
    file_size: object.map_file_size,
    uploaded_at: object.map_uploaded_at,
    image_url: imageUrl,
    points: toTravelObjectMapPoints(points),
  };
};

export const createTravelObjectMapUploadUrl = async ({
  objectId,
  fileName,
  contentType,
  fileSize,
}: {
  objectId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
}): Promise<{ upload_url: string; storage_path: string }> => {
  ensureTravelObjectMapFileMeta({ fileName, contentType, fileSize });

  const object = await fetchTravelObjectByIdRaw(objectId);
  if (!object) {
    throw new Error('Объект не найден');
  }

  const storagePath = objectMapStorageService.buildObjectMapPath(objectId, fileName);
  const { signedUrl } = await objectMapStorageService.createSignedUploadUrl(SKUD_OBJECT_MAPS_BUCKET, storagePath);

  return {
    upload_url: signedUrl,
    storage_path: storagePath,
  };
};

export const confirmTravelObjectMapUpload = async ({
  objectId,
  storagePath,
  fileName,
  contentType,
  fileSize,
}: {
  objectId: string;
  storagePath: string;
  fileName: string;
  contentType: string;
  fileSize: number;
}): Promise<ITravelObjectMap> => {
  ensureTravelObjectMapFileMeta({ fileName, contentType, fileSize });

  const object = await fetchTravelObjectByIdRaw(objectId);
  if (!object) {
    throw new Error('Объект не найден');
  }

  const normalizedStoragePath = normalizeTravelObjectMapPath(storagePath);
  if (!normalizedStoragePath || !normalizedStoragePath.startsWith(`travel-objects/${objectId}/`)) {
    throw new Error('Некорректный путь файла карты');
  }

  await objectMapStorageService.ensureObjectExists(SKUD_OBJECT_MAPS_BUCKET, normalizedStoragePath);

  const previousStoragePath = normalizeTravelObjectMapPath(object.map_storage_path);
  const uploadedAt = new Date().toISOString();

  try {
    await execute(
      `UPDATE skud_objects
       SET map_storage_path = $1, map_file_name = $2, map_mime_type = $3,
           map_file_size = $4, map_uploaded_at = $5, updated_at = $6
       WHERE id = $7`,
      [normalizedStoragePath, fileName.trim(), contentType, fileSize, uploadedAt, uploadedAt, objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  try {
    await execute(
      'DELETE FROM skud_object_map_points WHERE object_id = $1',
      [objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (previousStoragePath && previousStoragePath !== normalizedStoragePath) {
    await objectMapStorageService.removeObject(SKUD_OBJECT_MAPS_BUCKET, previousStoragePath);
  }

  const map = await getTravelObjectMap(objectId);
  if (!map) {
    throw new Error('Не удалось сохранить карту объекта');
  }

  return map;
};

export const saveTravelObjectMapPoints = async ({
  objectId,
  points,
}: {
  objectId: string;
  points: ITravelObjectMapPoint[];
}): Promise<ITravelObjectMap> => {
  const object = await fetchTravelObjectByIdRaw(objectId);
  if (!object) {
    throw new Error('Объект не найден');
  }

  const storagePath = normalizeTravelObjectMapPath(object.map_storage_path);
  if (!storagePath) {
    throw new Error('Сначала загрузите карту объекта');
  }

  const objectMappings = await fetchTravelMappingsRaw();
  const allowedAccessPoints = new Set(
    objectMappings
      .filter(mapping => mapping.object_id === objectId)
      .map(mapping => normalizeAccessPoint(mapping.access_point_name))
      .filter((value): value is string => !!value),
  );

  const normalizedPoints = sortTravelObjectMapPoints(points.map(point => {
    const normalizedAccessPointName = normalizeAccessPoint(point.access_point_name);
    if (!normalizedAccessPointName) {
      throw new Error('Укажите точку доступа для маркера');
    }
    if (!allowedAccessPoints.has(normalizedAccessPointName)) {
      throw new Error(`Точка доступа "${normalizedAccessPointName}" не привязана к выбранному объекту`);
    }

    return {
      access_point_name: normalizedAccessPointName,
      x_ratio: normalizeRatio(point.x_ratio),
      y_ratio: normalizeRatio(point.y_ratio),
    };
  }));

  const uniquePointNames = new Set<string>();
  for (const point of normalizedPoints) {
    if (uniquePointNames.has(point.access_point_name)) {
      throw new Error(`Точка доступа "${point.access_point_name}" размечена несколько раз`);
    }
    uniquePointNames.add(point.access_point_name);
  }

  if (normalizedPoints.length > 0) {
    try {
      await execute(
        `DELETE FROM skud_object_map_points
         WHERE access_point_name = ANY($1::text[]) AND object_id <> $2`,
        [normalizedPoints.map(point => point.access_point_name), objectId],
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  try {
    await execute(
      'DELETE FROM skud_object_map_points WHERE object_id = $1',
      [objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (normalizedPoints.length > 0) {
    const params: unknown[] = [];
    const groups: string[] = [];
    for (const point of normalizedPoints) {
      params.push(objectId);
      params.push(point.access_point_name);
      params.push(point.x_ratio);
      params.push(point.y_ratio);
      groups.push(`($${params.length - 3}, $${params.length - 2}, $${params.length - 1}, $${params.length})`);
    }
    try {
      await execute(
        `INSERT INTO skud_object_map_points (object_id, access_point_name, x_ratio, y_ratio) VALUES ${groups.join(', ')}`,
        params,
      );
    } catch (error) {
      throw formatTravelFeatureError(error);
    }
  }

  const map = await getTravelObjectMap(objectId);
  if (!map) {
    throw new Error('Не удалось сохранить маркеры карты');
  }

  return map;
};

export const deleteTravelObjectMap = async (objectId: string): Promise<void> => {
  const object = await fetchTravelObjectByIdRaw(objectId);
  if (!object) {
    throw new Error('Объект не найден');
  }

  const storagePath = normalizeTravelObjectMapPath(object.map_storage_path);
  if (storagePath) {
    await objectMapStorageService.removeObject(SKUD_OBJECT_MAPS_BUCKET, storagePath);
  }

  try {
    await execute(
      'DELETE FROM skud_object_map_points WHERE object_id = $1',
      [objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  try {
    await execute(
      `UPDATE skud_objects
       SET map_storage_path = NULL, map_file_name = NULL, map_mime_type = NULL,
           map_file_size = NULL, map_uploaded_at = NULL, updated_at = $1
       WHERE id = $2`,
      [new Date().toISOString(), objectId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

export const getAccessPointMapView = async (accessPointName: string): Promise<IAccessPointMapView | null> => {
  const normalizedAccessPointName = normalizeAccessPoint(accessPointName);
  if (!normalizedAccessPointName) {
    throw new Error('Не указана точка доступа');
  }

  let point: Pick<ITravelObjectMapPointRow, 'object_id' | 'access_point_name' | 'x_ratio' | 'y_ratio'> | null;
  try {
    point = await queryOne<Pick<ITravelObjectMapPointRow, 'object_id' | 'access_point_name' | 'x_ratio' | 'y_ratio'>>(
      `SELECT object_id, access_point_name, x_ratio, y_ratio FROM skud_object_map_points
       WHERE access_point_name = $1
       LIMIT 1`,
      [normalizedAccessPointName],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (!point) {
    return null;
  }

  const object = await fetchTravelObjectByIdRaw(point.object_id);
  if (!object) {
    return null;
  }

  const storagePath = normalizeTravelObjectMapPath(object.map_storage_path);
  if (!storagePath) {
    return null;
  }

  const imageUrl = await objectMapStorageService.createSignedDownloadUrl(SKUD_OBJECT_MAPS_BUCKET, storagePath);

  return {
    object_id: object.id,
    object_name: object.name,
    access_point_name: point.access_point_name.trim(),
    image_url: imageUrl,
    x_ratio: Number(point.x_ratio),
    y_ratio: Number(point.y_ratio),
  };
};


const getScopedEmployees = async ({
  month,
  departmentId,
  employeeId,
}: ITravelScopeParams): Promise<ITravelEmployeeRow[]> => {
  void month;
  return fetchEmployeeScope({ departmentId, employeeId });
};

export const rebuildTravelSegmentsForScope = async ({
  month,
  departmentId,
  employeeId,
}: ITravelScopeParams): Promise<{ segmentCount: number; employeeCount: number }> => {
  const employees = await getScopedEmployees({ month, departmentId, employeeId });
  const employeeIds = employees.map(employee => employee.id);
  const { startDate, endDate } = toMonthRange(month);

  const { segments } = await calculateAndSyncTravelSegments({
    employeeIds,
    startDate,
    endDate,
  });
  invalidateTravelSegmentsCache();

  return {
    segmentCount: segments.length,
    employeeCount: employeeIds.length,
  };
};

export const listTravelSegments = async ({
  month,
  departmentId,
  employeeId,
  status,
}: ITravelScopeParams & { status?: TravelSegmentStatus | 'problem' }): Promise<ITravelSegmentListItem[]> => {
  await loadConfiguredTravelLimitMinutes();

  const cacheKey = buildTravelSegmentsCacheKey({ month, departmentId, employeeId, status });
  const cached = travelSegmentsCache.get(cacheKey);
  if (cached) {
    return cached.data;
  }

  const inFlight = travelSegmentsInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const loadPromise = (async () => {
    const employees = await getScopedEmployees({ month, departmentId, employeeId });
    const employeeIds = employees.map(employee => employee.id);
    const employeeMap = new Map<number, ITravelEmployeeRow>(employees.map(employee => [employee.id, employee]));
    const departmentMap = await fetchDepartmentsMap(
      employees.map(employee => employee.org_department_id).filter((value): value is string => !!value),
    );
    const { startDate, endDate } = toMonthRange(month);

    if (employeeIds.length === 0) return [];

    const segments = await fetchStoredTravelSegments({
      employeeIds,
      startDate,
      endDate,
      status,
    });

    const objectIds = [...new Set(
      segments.flatMap(segment => [segment.from_object_id, segment.to_object_id]).filter((value): value is string => !!value),
    )];
    const objects = objectIds.length > 0
      ? await fetchTravelObjectsRaw()
      : [];
    const objectNameById = new Map<string, string>(objects.map(object => [object.id, object.name]));

    const approverIds = [...new Set(
      segments.map(segment => segment.approved_by).filter((value): value is string => !!value),
    )];
    const approverNames = await fetchApproverNames(approverIds);

    return segments.map(segment => {
      const employee = employeeMap.get(segment.employee_id);
      const departmentIdValue = employee?.org_department_id || null;
      return {
        id: segment.id || segmentKey(segment),
        employee_id: segment.employee_id,
        employee_name: employee?.full_name || `#${segment.employee_id}`,
        department_id: departmentIdValue,
        department_name: departmentIdValue ? departmentMap.get(departmentIdValue) || null : null,
        work_date: segment.work_date,
        from_object_id: segment.from_object_id,
        from_object_name: segment.from_object_id ? objectNameById.get(segment.from_object_id) || null : null,
        to_object_id: segment.to_object_id,
        to_object_name: segment.to_object_id ? objectNameById.get(segment.to_object_id) || null : null,
        from_access_point_name: segment.from_access_point_name,
        to_access_point_name: segment.to_access_point_name,
        exit_time: segment.exit_time,
        entry_time: segment.entry_time,
        actual_minutes: segment.actual_minutes,
        norm_minutes: segment.norm_minutes,
        max_credit_minutes: segment.max_credit_minutes,
        credited_minutes: segment.credited_minutes,
        delay_minutes: segment.delay_minutes,
        status: segment.status,
        approved_by: segment.approved_by,
        approved_by_name: segment.approved_by ? approverNames.get(segment.approved_by) || null : null,
        approved_at: segment.approved_at,
        approval_comment: segment.approval_comment,
        created_at: segment.created_at,
        updated_at: segment.updated_at,
      };
    });
  })();

  travelSegmentsInFlight.set(cacheKey, loadPromise);

  try {
    const data = await loadPromise;
    travelSegmentsCache.set(cacheKey, { data });
    return data;
  } finally {
    travelSegmentsInFlight.delete(cacheKey);
  }
};

export const getTravelHoursSummaryForRange = async ({
  employeeIds,
  startDate,
  endDate,
  persist = true,
  exec,
}: IRebuildTravelParams & { persist?: boolean }): Promise<Map<string, ITravelDaySummary>> => {
  try {
    const { summaryByDay } = await calculateAndSyncTravelSegments({
      employeeIds, startDate, endDate, persist, exec,
    });
    return summaryByDay;
  } catch (error) {
    if (isMissingTableError(error)) {
      console.warn('[travel] feature tables are missing, returning empty summary');
      return new Map();
    }
    if (isMissingTravelLimitError(error)) {
      console.warn('[travel] limit is not configured, returning empty summary');
      return new Map();
    }
    throw error;
  }
};

export const travelMinutesToHours = (minutes: number): number => minutesToHours(minutes);

const fetchSegmentRowById = async (segmentId: string): Promise<ITravelSegmentRow | null> => {
  try {
    return await queryOne<ITravelSegmentRow>(
      `SELECT ${TRAVEL_SEGMENT_COLUMNS} FROM skud_travel_segments WHERE id = $1`,
      [segmentId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }
};

const decorateSegmentRow = async (
  row: ITravelSegmentRow,
): Promise<ITravelSegmentListItem> => {
  const employeeRows = await fetchEmployeeRowsByIds([row.employee_id]);
  const employee = employeeRows[0] || null;
  const departmentMap = employee?.org_department_id
    ? await fetchDepartmentsMap([employee.org_department_id])
    : new Map<string, string>();
  const objectIds = [row.from_object_id, row.to_object_id].filter((value): value is string => !!value);
  const objects = objectIds.length > 0 ? await fetchTravelObjectsRaw() : [];
  const objectNameById = new Map<string, string>(objects.map(object => [object.id, object.name]));
  const approverNames = row.approved_by ? await fetchApproverNames([row.approved_by]) : new Map<string, string>();

  return {
    id: row.id,
    employee_id: row.employee_id,
    employee_name: employee?.full_name || `#${row.employee_id}`,
    department_id: employee?.org_department_id || null,
    department_name: employee?.org_department_id ? departmentMap.get(employee.org_department_id) || null : null,
    work_date: row.work_date,
    from_object_id: row.from_object_id,
    from_object_name: row.from_object_id ? objectNameById.get(row.from_object_id) || null : null,
    to_object_id: row.to_object_id,
    to_object_name: row.to_object_id ? objectNameById.get(row.to_object_id) || null : null,
    from_access_point_name: row.from_access_point_name,
    to_access_point_name: row.to_access_point_name,
    exit_time: row.exit_time,
    entry_time: row.entry_time,
    actual_minutes: row.actual_minutes,
    norm_minutes: row.norm_minutes,
    max_credit_minutes: row.max_credit_minutes,
    credited_minutes: row.credited_minutes,
    delay_minutes: row.delay_minutes,
    status: row.status,
    approved_by: row.approved_by,
    approved_by_name: row.approved_by ? approverNames.get(row.approved_by) || null : null,
    approved_at: row.approved_at,
    approval_comment: row.approval_comment,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
};

export const listTravelSegmentsForEmployeeDay = async ({
  employeeId,
  workDate,
}: {
  employeeId: number;
  workDate: string;
}): Promise<ITravelSegmentListItem[]> => {
  await loadConfiguredTravelLimitMinutes();

  let rows: ITravelSegmentRow[];
  try {
    rows = await query<ITravelSegmentRow>(
      `SELECT ${TRAVEL_SEGMENT_COLUMNS} FROM skud_travel_segments
       WHERE employee_id = $1 AND work_date = $2
       ORDER BY exit_time ASC`,
      [employeeId, workDate],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  if (rows.length === 0) return [];

  const employees = await fetchEmployeeRowsByIds([employeeId]);
  const employee = employees[0] || null;
  const departmentMap = employee?.org_department_id
    ? await fetchDepartmentsMap([employee.org_department_id])
    : new Map<string, string>();

  const objectIds = [...new Set(
    rows.flatMap(row => [row.from_object_id, row.to_object_id]).filter((value): value is string => !!value),
  )];
  const objects = objectIds.length > 0 ? await fetchTravelObjectsRaw() : [];
  const objectNameById = new Map<string, string>(objects.map(object => [object.id, object.name]));

  const approverIds = [...new Set(rows.map(row => row.approved_by).filter((value): value is string => !!value))];
  const approverNames = await fetchApproverNames(approverIds);

  return rows.map(row => ({
    id: row.id,
    employee_id: row.employee_id,
    employee_name: employee?.full_name || `#${row.employee_id}`,
    department_id: employee?.org_department_id || null,
    department_name: employee?.org_department_id ? departmentMap.get(employee.org_department_id) || null : null,
    work_date: row.work_date,
    from_object_id: row.from_object_id,
    from_object_name: row.from_object_id ? objectNameById.get(row.from_object_id) || null : null,
    to_object_id: row.to_object_id,
    to_object_name: row.to_object_id ? objectNameById.get(row.to_object_id) || null : null,
    from_access_point_name: row.from_access_point_name,
    to_access_point_name: row.to_access_point_name,
    exit_time: row.exit_time,
    entry_time: row.entry_time,
    actual_minutes: row.actual_minutes,
    norm_minutes: row.norm_minutes,
    max_credit_minutes: row.max_credit_minutes,
    credited_minutes: row.credited_minutes,
    delay_minutes: row.delay_minutes,
    status: row.status,
    approved_by: row.approved_by,
    approved_by_name: row.approved_by ? approverNames.get(row.approved_by) || null : null,
    approved_at: row.approved_at,
    approval_comment: row.approval_comment,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
};

export const approveTravelSegment = async ({
  segmentId,
  userId,
  comment,
}: {
  segmentId: string;
  userId: string;
  comment?: string | null;
}): Promise<ITravelSegmentListItem> => {
  const existing = await fetchSegmentRowById(segmentId);
  if (!existing) throw new Error('Сегмент передвижения не найден');
  // Допускаем пересмотр решения: pending → решить, approved/rejected → переключить.
  if (!['pending', 'approved', 'rejected'].includes(existing.status)) {
    throw new Error('По этому сегменту решение не требуется');
  }

  const now = new Date().toISOString();
  try {
    await execute(
      `UPDATE skud_travel_segments
       SET status = 'approved',
           credited_minutes = $1,
           approved_by = $2,
           approved_at = $3,
           approval_comment = $4,
           updated_at = $5
       WHERE id = $6`,
      [existing.actual_minutes, userId, now, comment ?? null, now, segmentId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  invalidateTravelSegmentsCache();

  const updated = await fetchSegmentRowById(segmentId);
  if (!updated) throw new Error('Сегмент пропал после обновления');
  return decorateSegmentRow(updated);
};

export const rejectTravelSegment = async ({
  segmentId,
  userId,
  comment,
}: {
  segmentId: string;
  userId: string;
  comment?: string | null;
}): Promise<ITravelSegmentListItem> => {
  const existing = await fetchSegmentRowById(segmentId);
  if (!existing) throw new Error('Сегмент передвижения не найден');
  // Допускаем пересмотр решения: pending → решить, approved/rejected → переключить.
  if (!['pending', 'approved', 'rejected'].includes(existing.status)) {
    throw new Error('По этому сегменту решение не требуется');
  }

  const now = new Date().toISOString();
  try {
    await execute(
      `UPDATE skud_travel_segments
       SET status = 'rejected',
           credited_minutes = $1,
           approved_by = $2,
           approved_at = $3,
           approval_comment = $4,
           updated_at = $5
       WHERE id = $6`,
      [existing.norm_minutes ?? 0, userId, now, comment ?? null, now, segmentId],
    );
  } catch (error) {
    throw formatTravelFeatureError(error);
  }

  invalidateTravelSegmentsCache();

  const updated = await fetchSegmentRowById(segmentId);
  if (!updated) throw new Error('Сегмент пропал после обновления');
  return decorateSegmentRow(updated);
};

export const getTravelSegmentEmployeeId = async (segmentId: string): Promise<number | null> => {
  const row = await fetchSegmentRowById(segmentId);
  return row ? row.employee_id : null;
};
