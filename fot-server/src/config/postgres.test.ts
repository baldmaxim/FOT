import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createConcurrencyLimiter } from '../utils/concurrency-limiter.js';

// vi.mock() поднимается выше всех import'ов, поэтому factory не может
// ссылаться на обычные `const` — они объявлены ниже в TDZ. Поднимаем mock-
// инстансы через vi.hoisted(), он гарантирует, что они инициализируются
// до vi.mock-факторий.
const { PoolCtor, mockQuery, mockConnect, mockEnd, mockOn } = vi.hoisted(() => {
  const mq = vi.fn();
  const mc = vi.fn();
  const me = vi.fn();
  const mo = vi.fn();
  // ВАЖНО: используем `function () {...}`, не arrow. Стрелочная функция
  // не имеет [[Construct]] и `new Pool()` бросит "not a constructor".
  return {
    PoolCtor: vi.fn(function MockPool() {
      return { query: mq, connect: mc, end: me, on: mo };
    }),
    mockQuery: mq,
    mockConnect: mc,
    mockEnd: me,
    mockOn: mo,
  };
});

vi.mock('pg', () => ({
  Pool: PoolCtor,
  types: { setTypeParser: vi.fn(), getTypeParser: vi.fn(() => (val: string) => val) },
}));

import {
  checkDbConnection,
  closeDb,
  createPgPoolConfig,
  execute,
  getPool,
  pool,
  query,
  queryOne,
  ReadOnlySnapshotError,
  runInReadOnlySnapshot,
  withReadOnlySnapshot,
  withTransaction,
} from './postgres.js';

beforeEach(async () => {
  await closeDb();
  PoolCtor.mockClear();
  mockQuery.mockReset();
  mockConnect.mockReset();
  mockEnd.mockReset();
  mockOn.mockReset();
});

afterEach(async () => {
  await closeDb();
});

describe('createPgPoolConfig', () => {
  it('собирает базовый конфиг из env (DATABASE_SSL=false в тестах)', () => {
    const cfg = createPgPoolConfig();
    expect(cfg.connectionString).toBeTruthy();
    expect(cfg.max).toBe(10);
    expect(cfg.statement_timeout).toBe(30000);
    expect(cfg.ssl).toBe(false);
  });

  it('применяет overrides (max/statement_timeout/ssl)', () => {
    const cfg = createPgPoolConfig({
      max: 25,
      statement_timeout: 5000,
      ssl: { rejectUnauthorized: true },
    });
    expect(cfg.max).toBe(25);
    expect(cfg.statement_timeout).toBe(5000);
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
  });
});

describe('getPool / pool alias', () => {
  it('создаёт Pool лениво (только при первом вызове)', () => {
    expect(PoolCtor).not.toHaveBeenCalled();
    getPool();
    expect(PoolCtor).toHaveBeenCalledTimes(1);
  });

  it('возвращает тот же singleton при повторном вызове', () => {
    const a = getPool();
    const b = getPool();
    expect(a).toBe(b);
    expect(PoolCtor).toHaveBeenCalledTimes(1);
  });

  it('регистрирует error handler на пуле', () => {
    getPool();
    expect(mockOn).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('error handler не выводит DATABASE_URL и не выводит весь err-объект', () => {
    getPool();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = mockOn.mock.calls[0][1] as (err: Error & { code?: string }) => void;
    const fakeErr = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    handler(fakeErr);
    expect(errSpy).toHaveBeenCalledOnce();
    const logged = errSpy.mock.calls[0].join(' ');
    expect(logged).toContain('ECONNRESET');
    expect(logged).toContain('connection reset');
    expect(logged).not.toContain('postgres://');
    expect(logged).not.toContain(process.env.DATABASE_URL ?? 'IMPOSSIBLE_PROBE');
    errSpy.mockRestore();
  });

  it('pool — это alias getPool', () => {
    expect(pool).toBe(getPool);
  });
});

describe('query / queryOne / execute', () => {
  it('query возвращает result.rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }], rowCount: 2 });
    const rows = await query<{ id: number }>('SELECT id FROM t', [42]);
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    expect(mockQuery).toHaveBeenCalledWith('SELECT id FROM t', [42]);
  });

  it('queryOne возвращает первую строку', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 1 }, { id: 2 }], rowCount: 2 });
    expect(await queryOne<{ id: number }>('SELECT id', [])).toEqual({ id: 1 });
  });

  it('queryOne возвращает null если строк нет', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect(await queryOne('SELECT 1', [])).toBeNull();
  });

  it('execute возвращает rowCount', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 7 });
    expect(await execute('DELETE FROM t WHERE x = $1', [1])).toBe(7);
  });

  it('execute возвращает 0 если rowCount = null', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: null });
    expect(await execute('DO $$ BEGIN END $$', [])).toBe(0);
  });
});

describe('withTransaction', () => {
  it('BEGIN / fn / COMMIT при успехе, всегда release', async () => {
    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    const clientRelease = vi.fn();
    mockConnect.mockResolvedValueOnce({ query: clientQuery, release: clientRelease });

    const result = await withTransaction(async client => {
      await client.query('INSERT INTO t VALUES ($1)', [1]);
      return 'ok';
    });

    expect(result).toBe('ok');
    const calls = clientQuery.mock.calls.map(c => c[0]);
    expect(calls).toEqual(['BEGIN', 'INSERT INTO t VALUES ($1)', 'COMMIT']);
    expect(clientRelease).toHaveBeenCalledOnce();
  });

  it('ROLLBACK + release при исключении внутри fn', async () => {
    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    const clientRelease = vi.fn();
    mockConnect.mockResolvedValueOnce({ query: clientQuery, release: clientRelease });

    await expect(
      withTransaction(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const calls = clientQuery.mock.calls.map(c => c[0]);
    expect(calls).toEqual(['BEGIN', 'ROLLBACK']);
    expect(clientRelease).toHaveBeenCalledOnce();
  });

  it('release всё равно срабатывает, если ROLLBACK сам упал', async () => {
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // BEGIN
      .mockRejectedValueOnce(new Error('rollback failed')); // ROLLBACK
    const clientRelease = vi.fn();
    mockConnect.mockResolvedValueOnce({ query: clientQuery, release: clientRelease });

    await expect(
      withTransaction(async () => {
        throw new Error('original');
      }),
    ).rejects.toThrow('original'); // оригинальная ошибка пробрасывается

    expect(clientRelease).toHaveBeenCalledOnce();
  });
});

describe('checkDbConnection', () => {
  it('возвращает true на успешный SELECT 1', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });
    expect(await checkDbConnection()).toBe(true);
  });

  it('возвращает false и логирует только code+message при ошибке', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }),
    );
    expect(await checkDbConnection()).toBe(false);
    const logged = errSpy.mock.calls[0].join(' ');
    expect(logged).toContain('ECONNREFUSED');
    expect(logged).toContain('connection refused');
    expect(logged).not.toContain('postgres://');
    errSpy.mockRestore();
  });
});

describe('closeDb', () => {
  it('закрывает пул и сбрасывает singleton', async () => {
    getPool(); // создаёт пул
    expect(PoolCtor).toHaveBeenCalledTimes(1);
    mockEnd.mockResolvedValueOnce(undefined);
    await closeDb();
    expect(mockEnd).toHaveBeenCalledOnce();

    // После closeDb следующий getPool создаёт НОВЫЙ пул.
    getPool();
    expect(PoolCtor).toHaveBeenCalledTimes(2);
  });

  it('идемпотентен: повторный вызов не падает и не зовёт end()', async () => {
    await closeDb(); // никакого пула не было
    expect(mockEnd).not.toHaveBeenCalled();
    await closeDb();
    expect(mockEnd).not.toHaveBeenCalled();
  });
});

describe('runInReadOnlySnapshot', () => {
  const snapshotClient = () => {
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    const clientQuery = vi.fn(async (sql: string) => {
      calls.push(sql);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active -= 1;
      return { rows: [{ sql }], rowCount: 1 };
    });
    const release = vi.fn();
    mockConnect.mockResolvedValueOnce({ query: clientQuery, release });
    return { calls, clientQuery, release, maxActive: () => maxActive };
  };

  it('query, getPool().query и вложенный withReadOnlySnapshot идут по одному клиенту снимка, по одному запросу', async () => {
    const client = snapshotClient();
    const result = await runInReadOnlySnapshot(async () => {
      const [a, b] = await Promise.all([query('SELECT 1'), getPool().query('SELECT 2')]);
      const nested = await withReadOnlySnapshot(async inner => (await inner.query('SELECT 3')).rows);
      return [a, b.rows, nested];
    });
    expect(result).toEqual([[{ sql: 'SELECT 1' }], [{ sql: 'SELECT 2' }], [{ sql: 'SELECT 3' }]]);
    expect(client.calls).toEqual([
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SELECT 1', 'SELECT 2', 'SELECT 3', 'COMMIT',
    ]);
    expect(client.maxActive()).toBe(1);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('транзакция на запись и новое соединение внутри снимка — ошибка', async () => {
    snapshotClient();
    await expect(runInReadOnlySnapshot(() => withTransaction(async () => 1))).rejects.toBeInstanceOf(ReadOnlySnapshotError);
    snapshotClient();
    await expect(runInReadOnlySnapshot(() => getPool().connect())).rejects.toBeInstanceOf(ReadOnlySnapshotError);
  });

  it('ошибка внутри — ROLLBACK и release; после снимка запросы снова идут в пул', async () => {
    const client = snapshotClient();
    await expect(runInReadOnlySnapshot(async () => {
      await query('SELECT 1');
      throw new Error('сбой');
    })).rejects.toThrow('сбой');
    expect(client.calls).toEqual(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SELECT 1', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    expect(await query('SELECT ok')).toEqual([{ ok: 1 }]);
  });

  it('отложенная работа, начатая в снимке, после его закрытия идёт в обычный пул', async () => {
    snapshotClient();
    let later: (() => Promise<unknown>) | null = null;
    await runInReadOnlySnapshot(async () => {
      later = () => query('SELECT later');
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ later: 1 }] });
    expect(await later!()).toEqual([{ later: 1 }]);
  });
});

describe('runInReadOnlySnapshot и общий ограничитель (как withBrigadeSlot)', () => {
  it('задача из очереди ограничителя продолжает в своём контексте, а не в контексте освободившего слот', async () => {
    const clientQuery = vi.fn(async (sql: string) => ({ rows: [{ via: 'snapshot', sql }], rowCount: 1 }));
    mockConnect.mockResolvedValue({ query: clientQuery, release: vi.fn() });
    mockQuery.mockImplementation(async (sql: string) => ({ rows: [{ via: 'pool', sql }] }));
    const slot = createConcurrencyLimiter(1);
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });

    // 1) Слот держит снимок, в очереди — обычный запрос экрана: после освобождения он идёт в пул.
    const inside = runInReadOnlySnapshot(() => slot(async () => {
      await gate;
      return query('SELECT inside');
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
    const outside = slot(() => query('SELECT outside'));
    releaseFirst();
    expect(await inside).toEqual([{ via: 'snapshot', sql: 'SELECT inside' }]);
    expect(await outside).toEqual([{ via: 'pool', sql: 'SELECT outside' }]);

    // 2) Наоборот: слот держит экран, в очереди — задача снимка: она остаётся в снимке.
    let releaseScreen: () => void = () => undefined;
    const screenGate = new Promise<void>(resolve => { releaseScreen = resolve; });
    const screen = slot(async () => {
      await screenGate;
      return query('SELECT screen');
    });
    const snapshotTask = runInReadOnlySnapshot(() => slot(() => query('SELECT queued')));
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseScreen();
    expect(await screen).toEqual([{ via: 'pool', sql: 'SELECT screen' }]);
    expect(await snapshotTask).toEqual([{ via: 'snapshot', sql: 'SELECT queued' }]);
  });
});
