import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

// «Приложить файл» к выделенным дням на настоящем PostgreSQL: один документ на всех, защита от двойного
// клика, точные корректировки, гонка с подачей табеля, удаление со всех дней, гонка очистки корректировки.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 8 }) : null;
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

// Замки табеля — настоящий lockTimesheetMonthsOnClient (тот же, что у подачи); «закрытые дни» — тестовая таблица.
vi.mock('./timesheet-lock.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./timesheet-lock.service.js')>()),
  findApprovalLocksForEmployeeDates: async (
    pairs: ReadonlyArray<{ employeeId: number; workDate: string }>,
    exec?: import('pg').PoolClient,
  ) => {
    const executor = exec ?? pg.pool!;
    const result = await executor.query<{ employee_id: number; work_date: string }>(
      `SELECT c.employee_id, c.work_date::text AS work_date
         FROM closed_days c
         JOIN unnest($1::int[], $2::date[]) AS p(employee_id, work_date)
           ON c.employee_id = p.employee_id AND c.work_date = p.work_date`,
      [pairs.map(p => p.employeeId), pairs.map(p => p.workDate)],
    );
    return new Map(result.rows.map(row => [
      `${row.employee_id}|${row.work_date}`,
      { id: 1, status: 'submitted', start_date: '2026-12-16', end_date: '2026-12-31' },
    ]));
  },
}));

import {
  attachCorrectionFile,
  CorrectionFileError,
  listDayCorrectionAttachments,
  loadCorrectionDocumentDays,
  loadForeignCorrectionDocumentIds,
  removeCorrectionDocument,
} from './correction-attachments-days.service.js';
import { purgeCorrectionAttachments } from './correction-attachments.service.js';
import { lockTimesheetMonthsOnClient } from './timesheet-lock.service.js';

const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const MGR = '00000000-0000-0000-0000-0000000000b1';
const OTHER = '00000000-0000-0000-0000-0000000000b2';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const adjustment = async (employeeId: number, workDate: string, sourceType = 'manual'): Promise<number> =>
  Number((await run(
    `INSERT INTO attendance_adjustments (employee_id, work_date, source_type, source_id, status)
     VALUES ($1, $2, $3, $3, 'vacation') RETURNING id`,
    [employeeId, workDate, sourceType],
  )).rows[0].id);

const attach = (
  target: Parameters<typeof attachCorrectionFile>[0]['target'],
  sha256 = SHA_A,
  uploadedBy = MGR,
) => attachCorrectionFile({
  target, fileName: 'Служебка.pdf', fileSize: 100, mimeType: 'application/pdf', r2Key: `r2/${Math.random()}`, sha256, uploadedBy,
});

const days = (...pairs: Array<[number, string]>) => ({ days: pairs.map(([employeeId, workDate]) => ({ employeeId, workDate })) });

const countDocs = async (): Promise<number> => (await run('SELECT COUNT(*)::int AS n FROM documents')).rows[0].n;
const linksOf = async (documentId: number): Promise<string[]> =>
  (await run(`SELECT entity_type || ':' || entity_id AS k FROM document_links WHERE document_id = $1 ORDER BY 1`, [documentId]))
    .rows.map(row => String(row.k));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(!PG_URL)('один файл на выделенные дни (PostgreSQL)', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS document_links, documents, attendance_adjustments, leave_requests, closed_days,
        employees, user_profiles CASCADE;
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
      CREATE TABLE document_links (
        id BIGSERIAL PRIMARY KEY,
        document_id BIGINT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        purpose TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (document_id, entity_type, entity_id, purpose)
      );
      CREATE TABLE attendance_adjustments (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        work_date DATE NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT,
        status TEXT NOT NULL
      );
      CREATE TABLE leave_requests (
        id SERIAL PRIMARY KEY,
        employee_id INTEGER, request_type TEXT, status TEXT,
        start_date DATE, end_date DATE, correction_date DATE, selected_dates DATE[]
      );
      CREATE TABLE closed_days (employee_id INTEGER, work_date DATE);
      INSERT INTO user_profiles VALUES ('${MGR}', 'Руководитель'), ('${OTHER}', 'Табельщица');
      INSERT INTO employees VALUES (10, 'Лазов Я. Р.'), (20, 'Мелешко А. Ю.'), (30, 'Мачков А. А.');
    `);
  });

  beforeEach(async () => {
    await run('TRUNCATE document_links, documents, attendance_adjustments, leave_requests, closed_days RESTART IDENTITY');
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('два сотрудника — один документ без сотрудника, ссылки на все корректировки дней, день без корректировки пропущен', async () => {
    const a1 = await adjustment(10, '2026-12-16');
    const a2 = await adjustment(10, '2026-12-17');
    const a3 = await adjustment(20, '2026-12-16');
    const a4 = await adjustment(20, '2026-12-16', 'leave_request'); // второй источник того же дня

    const result = await attach(days([10, '2026-12-16'], [10, '2026-12-17'], [20, '2026-12-16'], [30, '2026-12-16']));

    expect(result.reused).toBe(false);
    expect(result.attachedDays).toHaveLength(3);
    expect(result.skippedDays).toEqual([{ employeeId: 30, workDate: '2026-12-16' }]);
    expect(await countDocs()).toBe(1);
    const doc = (await run('SELECT employee_id, sha256 FROM documents WHERE id = $1', [result.attachment.id])).rows[0];
    expect(doc.employee_id).toBeNull();
    expect(doc.sha256).toBe(SHA_A);
    expect(await linksOf(result.attachment.id)).toEqual(
      [a1, a2, a3, a4].map(id => `attendance_adjustment:${id}`).sort(),
    );
  });

  it('один сотрудник — документ его, как раньше', async () => {
    await adjustment(10, '2026-12-16');
    const result = await attach(days([10, '2026-12-16']));
    expect((await run('SELECT employee_id FROM documents WHERE id = $1', [result.attachment.id])).rows[0].employee_id).toBe(10);
  });

  it('двойной клик — тот же документ; тот же PDF к другим дням или от другого автора — новый', async () => {
    await adjustment(10, '2026-12-16');
    await adjustment(10, '2026-12-17');
    const first = await attach(days([10, '2026-12-16']));

    const again = await attach(days([10, '2026-12-16']));
    expect(again.reused).toBe(true);
    expect(again.attachment.id).toBe(first.attachment.id);
    expect(await countDocs()).toBe(1);

    const otherDays = await attach(days([10, '2026-12-17']));
    expect(otherDays.reused).toBe(false);
    expect(await linksOf(first.attachment.id)).toHaveLength(1); // первый не расширился

    const otherAuthor = await attach(days([10, '2026-12-16']), SHA_A, OTHER);
    expect(otherAuthor.reused).toBe(false);
    expect(await countDocs()).toBe(3);

    const otherFile = await attach(days([10, '2026-12-16']), SHA_B);
    expect(otherFile.reused).toBe(false);
  });

  it('точные корректировки: файл только на переданные, соседняя корректировка дня не получает', async () => {
    const own = await adjustment(10, '2026-12-16', 'manual_object');
    await adjustment(10, '2026-12-16', 'manual');
    const result = await attach({ adjustmentIds: [own] });
    expect(await linksOf(result.attachment.id)).toEqual([`attendance_adjustment:${own}`]);
  });

  it('без корректировок — no_adjustments, ничего не записано', async () => {
    await expect(attach(days([30, '2026-12-16']))).rejects.toMatchObject({ code: 'no_adjustments' });
    expect(await countDocs()).toBe(0);
  });

  it('подача держит замок месяца и закрывает период — приложение ждёт и получает period_closed', async () => {
    await adjustment(10, '2026-12-16');
    const submit = await pg.pool!.connect();
    try {
      await submit.query('BEGIN');
      await lockTimesheetMonthsOnClient(submit, [{ employeeId: 10, workDate: '2026-12-16' }]);
      await submit.query(`INSERT INTO closed_days VALUES (10, '2026-12-16')`);

      let settled = false;
      const pending = attach(days([10, '2026-12-16'])).finally(() => { settled = true; });
      pending.catch(() => undefined);
      await sleep(300);
      expect(settled).toBe(false); // ждёт замок подачи

      await submit.query('COMMIT');
      await expect(pending).rejects.toMatchObject({ code: 'period_closed' });
    } finally {
      submit.release();
    }
    expect(await countDocs()).toBe(0);
  });

  it('файлы дня — по всем корректировкам дня, без дублей', async () => {
    await adjustment(10, '2026-12-16', 'manual');
    await adjustment(10, '2026-12-16', 'manual_object');
    const result = await attach(days([10, '2026-12-16']));
    const list = await listDayCorrectionAttachments(10, '2026-12-16');
    expect(list.map(item => item.id)).toEqual([result.attachment.id]);
    expect(list[0].source).toBe('adjustment');
  });

  describe('removeCorrectionDocument', () => {
    const setup = async () => {
      await adjustment(10, '2026-12-16');
      await adjustment(20, '2026-12-16');
      const { attachment } = await attach(days([10, '2026-12-16'], [20, '2026-12-16']));
      return attachment.id;
    };

    it('убирает со всех дней; ленивая ссылка «документы сотрудника» удалению не мешает', async () => {
      const id = await setup();
      await run(`INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
                 VALUES ($1, 'employee', '10', 'timesheet_correction')`, [id]);
      const removed = await removeCorrectionDocument({ documentId: id, expectedDays: 2, checkClosed: true });
      expect(removed.days).toHaveLength(2);
      expect(await countDocs()).toBe(0);
      expect((await run('SELECT COUNT(*)::int AS n FROM document_links')).rows[0].n).toBe(0);
    });

    it('файл заявления (ссылка или leave_request_id) — foreign, документ цел', async () => {
      const id = await setup();
      await run(`INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
                 VALUES ($1, 'leave_request', '5', 'leave_request_attachment')`, [id]);
      await expect(removeCorrectionDocument({ documentId: id, expectedDays: 2, checkClosed: true }))
        .rejects.toMatchObject({ code: 'foreign' });

      await run(`DELETE FROM document_links WHERE entity_type = 'leave_request'`);
      await run('UPDATE documents SET leave_request_id = 5 WHERE id = $1', [id]);
      await expect(removeCorrectionDocument({ documentId: id, expectedDays: 2, checkClosed: true }))
        .rejects.toMatchObject({ code: 'foreign' });
      expect(await countDocs()).toBe(1);
    });

    it('«чужие» для окна дня — те же, что отказ удаления', async () => {
      const own = await setup();
      await adjustment(30, '2026-12-17');
      const { attachment: byLink } = await attach(days([30, '2026-12-17']), SHA_B);
      await run(`INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
                 VALUES ($1, 'leave_request', '5', 'leave_request_attachment'),
                        ($2, 'employee', '10', 'timesheet_correction')`, [byLink.id, own]);
      expect([...await loadForeignCorrectionDocumentIds([own, byLink.id])]).toEqual([byLink.id]);
      await run('UPDATE documents SET leave_request_id = 5 WHERE id = $1', [own]);
      expect([...await loadForeignCorrectionDocumentIds([own, byLink.id])].sort()).toEqual([own, byLink.id].sort());
    });

    it('в подтверждении было другое число дней — changed', async () => {
      const id = await setup();
      await expect(removeCorrectionDocument({ documentId: id, expectedDays: 1, checkClosed: true }))
        .rejects.toBeInstanceOf(CorrectionFileError);
      expect(await countDocs()).toBe(1);
    });

    it('закрытый день — period_closed; путь «Согласований» (checkClosed=false) удаляет', async () => {
      const id = await setup();
      await run(`INSERT INTO closed_days VALUES (20, '2026-12-16')`);
      await expect(removeCorrectionDocument({ documentId: id, expectedDays: 2, checkClosed: true }))
        .rejects.toMatchObject({ code: 'period_closed' });
      await removeCorrectionDocument({ documentId: id, expectedDays: null, checkClosed: false });
      expect(await countDocs()).toBe(0);
    });

    it('подача закрыла период, пока шло удаление — ждёт замок и получает period_closed', async () => {
      const id = await setup();
      const submit = await pg.pool!.connect();
      try {
        await submit.query('BEGIN');
        await lockTimesheetMonthsOnClient(submit, [{ employeeId: 20, workDate: '2026-12-31' }]);
        await submit.query(`INSERT INTO closed_days VALUES (20, '2026-12-16')`);
        const pending = removeCorrectionDocument({ documentId: id, expectedDays: 2, checkClosed: true });
        pending.catch(() => undefined);
        await sleep(300);
        await submit.query('COMMIT');
        await expect(pending).rejects.toMatchObject({ code: 'period_closed' });
      } finally {
        submit.release();
      }
      expect(await countDocs()).toBe(1);
    });
  });

  it('очистка снятой корректировки не теряет файл, на который в это время ставят ссылку', async () => {
    const a1 = await adjustment(10, '2026-12-16');
    const a2 = await adjustment(10, '2026-12-17');
    const { attachment } = await attach({ adjustmentIds: [a1] });

    // Перенос вложений на другую корректировку (как moveCorrectionAttachments) ещё не закоммичен.
    const move = await pg.pool!.connect();
    try {
      await move.query('BEGIN');
      await move.query(
        `INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
         VALUES ($1, 'attendance_adjustment', $2, 'timesheet_correction')`,
        [attachment.id, String(a2)],
      );
      const purge = purgeCorrectionAttachments(a1);
      await sleep(300);
      await move.query('COMMIT');
      expect(await purge).toEqual([]);
    } finally {
      move.release();
    }
    expect(await countDocs()).toBe(1);
    expect((await loadCorrectionDocumentDays([attachment.id])).get(attachment.id)).toEqual([
      { employeeId: 10, workDate: '2026-12-17' },
    ]);
  });
});
