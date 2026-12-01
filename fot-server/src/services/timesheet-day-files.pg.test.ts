import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

// «Файлы дня» на настоящем PostgreSQL: создание, список, удаление в транзакции, отказ при
// чужой ссылке, скрытие soft-deleted. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая
// БД (таблицы пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 5 }) : null;
  const pool = () => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) =>
      (await pool().query(sql, params as unknown[])).rows[0] ?? null,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool().connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});

import {
  createDayFile, deleteDayFile, employeeExists, findSameDayFile, listDayFiles, loadDayFileLink,
} from './timesheet-day-files.service.js';

const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const HR = '00000000-0000-0000-0000-0000000000a1';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const save = (workDate = '2026-10-18', fileName = 'служебка.pdf', sha256 = SHA_A, r2Key = `documents/10/${fileName}`) => createDayFile({
  employeeId: 10, workDate, fileName, fileSize: 100, sha256, mimeType: 'application/pdf', r2Key, uploadedBy: HR,
});

const create = async (workDate = '2026-10-18', fileName = 'служебка.pdf', sha256 = SHA_A) =>
  (await save(workDate, fileName, sha256)).file;

const countDocs = async (): Promise<number> => (await run('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n;

describe.skipIf(!PG_URL)('файлы дня табеля на PostgreSQL', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS document_links, documents, employees, user_profiles CASCADE;
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE employees (id integer PRIMARY KEY, full_name text);
      CREATE TABLE documents (
        id BIGSERIAL PRIMARY KEY,
        employee_id INTEGER REFERENCES employees(id),
        leave_request_id BIGINT,
        category TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        uploaded_by UUID NOT NULL REFERENCES user_profiles(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        deleted_at TIMESTAMPTZ,
        sha256 CHAR(64)
      );
      -- Как в миграции 020.
      CREATE TABLE document_links (
        id BIGSERIAL PRIMARY KEY,
        document_id BIGINT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        purpose TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (document_id, entity_type, entity_id, purpose)
      );
      INSERT INTO user_profiles VALUES ('${HR}', 'Андрусевич Алина Романовна');
      INSERT INTO employees VALUES (10, 'Асроров А. А.');
    `);
  });

  beforeEach(async () => {
    await run('TRUNCATE document_links, documents RESTART IDENTITY');
  });

  afterAll(async () => {
    await run('DROP TABLE IF EXISTS document_links, documents, employees, user_profiles CASCADE');
    await pg.pool?.end();
  });

  it('создаёт документ без сотрудника и ссылку на день; список — только этого дня', async () => {
    const created = await create();
    await create('2026-10-19', 'другой день.pdf');

    const doc = await run('SELECT employee_id, category FROM documents WHERE id = $1', [created.id]);
    expect(doc.rows[0]).toEqual({ employee_id: null, category: 'timesheet_correction' });

    const files = await listDayFiles(10, '2026-10-18');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ id: created.id, original_name: 'служебка.pdf', uploader_name: 'Андрусевич Алина Романовна' });
    expect(files[0].uploaded_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await loadDayFileLink(created.id)).toEqual({ employeeId: 10, workDate: '2026-10-18' });
  });

  it('удаляет документ и ссылку, возвращает ключ R2 и имя', async () => {
    const created = await create();
    expect(await deleteDayFile(created.id)).toEqual({ deleted: true, r2Key: 'documents/10/служебка.pdf', fileName: 'служебка.pdf' });
    expect((await run('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n).toBe(0);
    expect((await run('SELECT COUNT(*)::int AS n FROM document_links')).rows[0].n).toBe(0);
    expect(await listDayFiles(10, '2026-10-18')).toEqual([]);
  });

  it('при чужой ссылке ничего не удаляет', async () => {
    const created = await create();
    await run(`INSERT INTO document_links (document_id, entity_type, entity_id, purpose) VALUES ($1, 'leave_request', '77', 'scan')`, [created.id]);
    expect(await deleteDayFile(created.id)).toEqual({ deleted: false, r2Key: null, fileName: null });
    expect((await run('SELECT COUNT(*)::int AS n FROM document_links')).rows[0].n).toBe(2);
    expect((await run('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n).toBe(1);
  });

  it('документ сотрудника (employee_id задан) не удаляет', async () => {
    const created = await create();
    await run('UPDATE documents SET employee_id = 10 WHERE id = $1', [created.id]);
    expect((await deleteDayFile(created.id)).deleted).toBe(false);
    expect((await run('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n).toBe(1);
  });

  it('soft-deleted не показывается и не находится по ссылке', async () => {
    const created = await create();
    await run('UPDATE documents SET deleted_at = NOW() WHERE id = $1', [created.id]);
    expect(await listDayFiles(10, '2026-10-18')).toEqual([]);
    expect(await loadDayFileLink(created.id)).toBeNull();
  });

  it('тот же файл к тому же дню повторно — прежняя запись, без второго документа', async () => {
    const first = await save();
    const again = await save('2026-10-18', 'служебка.pdf', SHA_A, 'documents/10/другой-ключ.pdf');
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, file: { id: first.file.id, r2_key: 'documents/10/служебка.pdf' } });
    expect(await countDocs()).toBe(1);
    expect((await run('SELECT sha256 FROM documents')).rows[0].sha256).toBe(SHA_A);
  });

  it('другой файл к тому же дню и тот же файл к другому дню — новые записи', async () => {
    await save();
    expect((await save('2026-10-18', 'служебка.pdf', SHA_B)).created).toBe(true);
    expect((await save('2026-10-19', 'служебка.pdf', SHA_A)).created).toBe(true);
    expect(await countDocs()).toBe(3);
    expect(await listDayFiles(10, '2026-10-18')).toHaveLength(2);
  });

  it('одновременная загрузка того же файла ждёт идущую и не создаёт второй документ', async () => {
    // Первая загрузка — в незакоммиченной транзакции под тем же замком дня.
    const first = await pg.pool!.connect();
    try {
      await first.query('BEGIN');
      await first.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['timesheet_day_file:10|2026-10-18']);
      const doc = await first.query<{ id: string }>(
        `INSERT INTO documents (category, file_name, file_size, mime_type, r2_key, uploaded_by, sha256)
           VALUES ('timesheet_correction', 'служебка.pdf', 100, 'application/pdf', 'documents/10/k1.pdf', $1, $2) RETURNING id`,
        [HR, SHA_A],
      );
      await first.query(
        `INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
           VALUES ($1, 'timesheet_day', '10|2026-10-18', 'timesheet_day_file')`,
        [doc.rows[0].id],
      );

      const second = save('2026-10-18', 'служебка.pdf', SHA_A, 'documents/10/k2.pdf');
      await new Promise(resolve => setTimeout(resolve, 150));
      await first.query('COMMIT');

      expect(await second).toMatchObject({ created: false, file: { id: Number(doc.rows[0].id) } });
    } finally {
      first.release();
    }
    expect(await countDocs()).toBe(1);
    expect((await run('SELECT COUNT(*)::int AS n FROM document_links')).rows[0].n).toBe(1);
  });

  it('запись без sha256 (до фикса) узнаётся по имени и размеру', async () => {
    const legacy = await create();
    await run('UPDATE documents SET sha256 = NULL WHERE id = $1', [legacy.id]);
    const identity = { employeeId: 10, workDate: '2026-10-18', sha256: SHA_A, fileName: 'служебка.pdf', fileSize: 100 };
    expect((await findSameDayFile(identity))?.id).toBe(legacy.id);
    expect(await findSameDayFile({ ...identity, fileSize: 101 })).toBeNull();
    expect((await save()).created).toBe(false);
    expect(await countDocs()).toBe(1);
  });

  it('удалённый файл можно приложить заново', async () => {
    const created = await create();
    await deleteDayFile(created.id);
    expect((await save()).created).toBe(true);
    await run('UPDATE documents SET deleted_at = NOW()');
    expect((await save()).created).toBe(true);
  });

  it('employeeExists различает сотрудников', async () => {
    expect(await employeeExists(10)).toBe(true);
    expect(await employeeExists(999999)).toBe(false);
  });
});
