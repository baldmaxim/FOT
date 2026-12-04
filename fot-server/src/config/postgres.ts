// PostgreSQL runtime: пул соединений + thin-helpers поверх node-postgres.
//
// Используется сервисами runtime-кода (local-auth.service.ts и далее по
// мере переезда с supabase-js). НЕ предназначен для миграционных скриптов —
// они уже ходят к pg напрямую с собственным Pool/Client (см.
// fot-server/scripts/yandex-migration/*.ts).
//
// Безопасность логирования:
// - DATABASE_URL никогда не логируется. Объект ошибки pg, если в нём
//   случайно окажется connectionString, тоже не пишется целиком — мы
//   ограничиваемся `err.message` и `err.code`.
// - Параметры запроса (`params`) не логируются — могут содержать
//   bcrypt-хеши паролей, токены и т. п.

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { Pool, types, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';

import { env } from './env.js';

// Supabase REST отдавал `date`-колонки как ISO-строки `YYYY-MM-DD`.
// pg-node по умолчанию парсит их в JS Date — это ломает код в schedule/timesheet
// сервисах, которые делают `anchor.split('-')` или строковое сравнение
// `effectiveFrom > date`. Возвращаем поведение Supabase: keep date as string.
// 1082 = DATE OID в pg_type. Не трогаем 1114 (timestamp) и 1184 (timestamptz)
// — там у нас работа с Date уже отлажена.
types.setTypeParser(1082, (val: string) => val);

// pg-types' parseDateArray (textParsers.js) хардкодит parseDate и игнорирует
// наш override для OID 1082 — поэтому date[] (OID 1182) приходил как Date[],
// а Express сериализовал элементы в '2026-01-01T00:00:00.000Z'. Это ломало
// production_calendar.holidays/mandatory_holidays/pre_holidays и сравнения
// по 'YYYY-MM-DD' в schedule/timesheet (в т.ч. учёт праздников в нормах часов).
// Перевешиваем на parseStringArray, который уже зарегистрирован для text[] (1009).
// (@types/pg's TypeId enum не покрывает 1182/1009 — приходится приводить.)
const TEXT_ARRAY_OID = 1009 as Parameters<typeof types.getTypeParser>[0];
const DATE_ARRAY_OID = 1182 as Parameters<typeof types.setTypeParser>[0];
types.setTypeParser(DATE_ARRAY_OID, types.getTypeParser(TEXT_ARRAY_OID));

// Supabase REST (PostgREST) сериализовал INT8 (bigint) как JSON number.
// pg-node по умолчанию возвращает bigint как string (из-за риска переполнения
// Number.MAX_SAFE_INTEGER). У нас все bigint-колонки (employee_department_access.
// employee_id, employee_direct_reports.manager_employee_id, skud_events.id,
// documents.id, leave_requests.id и т.п.) — это последовательности; реальные
// значения < 2^53. Без этого парсера ломаются сравнения вроде
// `result.has(row.employee_id)` в Map<number, ...> и фильтры `id === employee.id`.
// 20 = INT8 OID. Если когда-то появится колонка с реально большими bigint —
// сменить локально через `SELECT bigcol::text` в нужном запросе.
types.setTypeParser(20, (val: string) => Number.parseInt(val, 10));

const parseBool = (raw: string | undefined, fallback: boolean): boolean => {
  if (raw === undefined || raw === '') return fallback;
  return raw.trim().toLowerCase() !== 'false';
};

const parseIntStrict = (raw: string, fieldName: string): number => {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${fieldName} должен быть положительным целым числом, получено: ${raw}`);
  }
  return n;
};

const buildSsl = (): PoolConfig['ssl'] => {
  if (!parseBool(env.DATABASE_SSL, true)) {
    return false;
  }
  const rejectUnauthorized = parseBool(env.DATABASE_SSL_REJECT_UNAUTHORIZED, true);
  if (env.DATABASE_SSL_CA_PATH) {
    return {
      rejectUnauthorized,
      ca: fs.readFileSync(env.DATABASE_SSL_CA_PATH, 'utf8'),
    };
  }
  return { rejectUnauthorized };
};

/**
 * Сборка PoolConfig из env с возможностью override (для тестов с
 * ephemeral-PG или ad-hoc connections без singleton'а).
 */
export const createPgPoolConfig = (overrides: Partial<PoolConfig> = {}): PoolConfig => {
  const base: PoolConfig = {
    connectionString: env.DATABASE_URL,
    max: parseIntStrict(env.DATABASE_POOL_MAX, 'DATABASE_POOL_MAX'),
    statement_timeout: parseIntStrict(env.DATABASE_STATEMENT_TIMEOUT_MS, 'DATABASE_STATEMENT_TIMEOUT_MS'),
    // Чекаут из пула при насыщении ждёт свободный коннект НЕ вечно: через 5с
    // acquire падает ошибкой → быстрый 503 вместо зависшего HTTP-хендлера.
    // Также ограничивает установку нового коннекта к Odyssey (видели ETIMEDOUT :6432).
    connectionTimeoutMillis: 5000,
    // TCP keepalive — чтобы простаивающие коннекты не отваливались молча через
    // Odyssey/NAT (pg по умолчанию keepAlive=false).
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: buildSsl(),
  };
  return { ...base, ...overrides };
};

let _pool: Pool | null = null;

const realPool = (): Pool => {
  if (_pool) return _pool;
  _pool = new Pool(createPgPoolConfig());
  // pg's Pool emits 'error' для idle-clients. Без обработчика — uncaught.
  // Логируем только сообщение/код, чтобы не вытащить connection string или
  // значения параметров через детали ошибки.
  _pool.on('error', err => {
    const code = (err as { code?: string }).code ?? 'UNKNOWN';
    console.error(`[pg] idle client error: ${code} ${err.message}`);
  });
  return _pool;
};

/**
 * Снимок только для чтения на весь асинхронный вызов (runInReadOnlySnapshot): все запросы через query/queryOne/execute,
 * getPool().query и вложенный withReadOnlySnapshot идут по одному клиенту в транзакции REPEATABLE READ READ ONLY.
 * Запросы снимка — строго по одному (tail): pg 8.20 предупреждает о параллельных client.query, а соединение всё равно
 * одно. Нужен расчётам, которые читают десятки таблиц разными модулями (платёжный «Остаток к выплате» для 1С): без
 * снимка ведомость, загруженная между двумя запросами, попала бы в начисления, но не в выплаты.
 */
interface ISnapshotScope {
  client: PoolClient;
  tail: Promise<unknown>;
  pool: Pool | null;
  facade: PoolClient | null;
  /**
   * Снимок закрыт (COMMIT, клиент вернулся в пул). Отложенная работа, начатая внутри (кеш, fire-and-forget), наследует
   * контекст AsyncLocalStorage — после закрытия она идёт в обычный пул, а не в чужой уже клиент.
   */
  closed: boolean;
}

const snapshotScope = new AsyncLocalStorage<ISnapshotScope>();

const openScope = (): ISnapshotScope | undefined => {
  const scope = snapshotScope.getStore();
  return scope && !scope.closed ? scope : undefined;
};

/** Запись или новое соединение внутри снимка только для чтения. */
export class ReadOnlySnapshotError extends Error {
  constructor(action: string) {
    super(`${action} внутри снимка только для чтения запрещено`);
    this.name = 'ReadOnlySnapshotError';
  }
}

/** Идёт ли вызов внутри runInReadOnlySnapshot. */
export const isInReadOnlySnapshot = (): boolean => openScope() !== undefined;

const inScope = <R>(scope: ISnapshotScope, run: () => Promise<R>): Promise<R> => {
  if (scope.closed) return Promise.reject(new ReadOnlySnapshotError('Запрос после закрытия снимка'));
  const next = scope.tail.then(run, run);
  scope.tail = next.catch(() => undefined);
  return next;
};

type AnyQuery = (...args: unknown[]) => Promise<unknown>;

/** Пул внутри снимка: query — по клиенту снимка, connect — ошибка (новое соединение снимок бы обошло). */
const scopePool = (scope: ISnapshotScope): Pool => {
  if (scope.pool) return scope.pool;
  const base = realPool();
  scope.pool = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => inScope(scope, () => (scope.client.query as unknown as AnyQuery).apply(scope.client, args));
      }
      if (prop === 'connect') return () => Promise.reject(new ReadOnlySnapshotError('Новое соединение'));
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return scope.pool;
};

/** Клиент вложенного withReadOnlySnapshot внутри снимка: тот же клиент, запросы по очереди, release — ничего. */
const scopeClient = (scope: ISnapshotScope): PoolClient => {
  if (scope.facade) return scope.facade;
  scope.facade = new Proxy(scope.client, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => inScope(scope, () => (target.query as unknown as AnyQuery).apply(target, args));
      }
      if (prop === 'release') return () => undefined;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return scope.facade;
};

/**
 * Lazy-init singleton Pool. Открывает соединения на первом запросе;
 * сам конструктор `new Pool()` соединений ещё не создаёт.
 *
 * Помимо использования внутренними helpers (query/queryOne/execute/
 * withTransaction), экспортирован для редких случаев: telemetry,
 * подписка на pool-events, ручной `client.connect()` через
 * `getPool().connect()`. Внутри runInReadOnlySnapshot — пул снимка (scopePool).
 */
export const getPool = (): Pool => {
  const scope = openScope();
  return scope ? scopePool(scope) : realPool();
};

// Alias под имя, под которым accessor значится во внешнем спеке API
// (рядом с query/queryOne/execute/withTransaction/...). Эквивалент
// getPool — вызов функции возвращает singleton Pool.
export { getPool as pool };

/** SELECT, возвращает массив строк. */
export const query = async <T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params?: readonly unknown[],
): Promise<T[]> => {
  const result = await getPool().query<T>(sql, params as unknown[] | undefined);
  return result.rows;
};

/** SELECT, возвращает первую строку или null. */
export const queryOne = async <T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params?: readonly unknown[],
): Promise<T | null> => {
  const result = await getPool().query<T>(sql, params as unknown[] | undefined);
  return result.rows[0] ?? null;
};

/** INSERT/UPDATE/DELETE без возврата строк. Возвращает rowCount. */
export const execute = async (sql: string, params?: readonly unknown[]): Promise<number> => {
  const result = await getPool().query(sql, params as unknown[] | undefined);
  return result.rowCount ?? 0;
};

/**
 * Исполнитель SQL: клиент транзакции (withTransaction) либо пул. Позволяет
 * писать функции, которые вызываются и самостоятельно, и внутри транзакции
 * вызывающего кода — критично для расчётов под advisory-lock: все чтения и
 * записи обязаны идти по ОДНОМУ соединению, иначе транзакция не видит
 * собственную незакоммиченную запись, а лишние соединения занимают пул.
 *
 * Сами обёртки «через exec, иначе пул» живут в модулях-потребителях поверх их
 * локально импортированных query/execute — так они остаются мокируемыми в тестах.
 */
export type DbExecutor = Pool | PoolClient;

/**
 * Транзакция. BEGIN/COMMIT/ROLLBACK автоматические; клиент возвращается
 * в пул даже при исключении.
 */
export const withTransaction = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
  if (isInReadOnlySnapshot()) throw new ReadOnlySnapshotError('Транзакция на запись');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ROLLBACK на уже-сломанном коннекте — игнорируем
    }
    throw err;
  } finally {
    client.release();
  }
};

/**
 * Только чтение из одного снимка БД (REPEATABLE READ): несколько SELECT видят одно
 * состояние, даже если между ними закоммитилась чужая запись. Внутри runInReadOnlySnapshot —
 * тот же снимок (клиент внешнего), без новой транзакции.
 */
export const withReadOnlySnapshot = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
  const scope = openScope();
  if (scope) return fn(scopeClient(scope));
  const client = await getPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ROLLBACK на уже-сломанном коннекте — игнорируем
    }
    throw err;
  } finally {
    client.release();
  }
};

/**
 * Весь вызов fn — в одном снимке только для чтения (см. ISnapshotScope): запросы любых модулей через этот файл видят
 * одно состояние БД, запись и новые соединения — ReadOnlySnapshotError. Вложенный вызов — тот же снимок.
 */
export const runInReadOnlySnapshot = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
  const existing = openScope();
  if (existing) return fn(scopeClient(existing));
  return withReadOnlySnapshot(client => {
    const scope: ISnapshotScope = { client, tail: Promise.resolve(), pool: null, facade: null, closed: false };
    return snapshotScope.run(scope, async () => {
      try {
        return await fn(scopeClient(scope));
      } finally {
        // COMMIT — только после последнего запроса снимка (запрос, начатый без await, иначе ушёл бы мимо транзакции).
        await scope.tail;
        scope.closed = true;
      }
    });
  });
};

/** Проверка живости коннекта. Возвращает true/false без бросания. */
export const checkDbConnection = async (): Promise<boolean> => {
  try {
    await getPool().query('SELECT 1');
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'UNKNOWN';
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[pg] checkDbConnection failed: ${code} ${message}`);
    return false;
  }
};

export interface IPoolStats {
  total: number;
  idle: number;
  waiting: number;
  max: number;
}

/**
 * Снимок состояния пула БЕЗ его создания. Возвращает null, пока пул не поднят
 * или уже закрыт: closeDb() обнуляет _pool до завершения p.end(), и вызов
 * getPool() из телеметрии поднял бы новый Pool прямо во время shutdown.
 */
export const getPoolStats = (): IPoolStats | null => {
  if (!_pool) return null;
  return {
    total: _pool.totalCount,
    idle: _pool.idleCount,
    waiting: _pool.waitingCount,
    max: Number.parseInt(env.DATABASE_POOL_MAX, 10),
  };
};

let _telemetryTimer: NodeJS.Timeout | null = null;

/**
 * Периодическая телеметрия пула. Логирует ТОЛЬКО при контеншне
 * (waitingCount > 0) — т.е. когда запросы стоят в очереди за коннектом.
 * Это прямой индикатор «пул мал / БД перегружена». Без контеншна молчит,
 * чтобы не флудить логи. Интервал — POOL_TELEMETRY_MS (по умолчанию 5000).
 * Идемпотентна. `unref()` — не держит event-loop при shutdown.
 */
export const startPoolTelemetry = (): void => {
  if (_telemetryTimer) return;
  const raw = Number.parseInt(process.env.POOL_TELEMETRY_MS ?? '', 10);
  const intervalMs = Number.isFinite(raw) && raw > 0 ? raw : 5000;
  const max = Number.parseInt(env.DATABASE_POOL_MAX, 10);
  _telemetryTimer = setInterval(() => {
    const p = getPool();
    if (p.waitingCount > 0) {
      console.warn(
        `[pg:pool] waiting=${p.waitingCount} total=${p.totalCount}/${max} idle=${p.idleCount}`,
      );
    }
  }, intervalMs);
  _telemetryTimer.unref();
};

/** Закрывает пул. Идемпотентно. Вызывать на graceful shutdown. */
export const closeDb = async (): Promise<void> => {
  if (_telemetryTimer) {
    clearInterval(_telemetryTimer);
    _telemetryTimer = null;
  }
  if (!_pool) return;
  const p = _pool;
  _pool = null;
  await p.end();
};
