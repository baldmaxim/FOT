import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

// Служебки табеля по периоду на настоящем PostgreSQL: «Весь месяц» ↔ половины, счётчик = список,
// удаление по своей подаче, повтор загрузки без копии, один черновик при одновременных загрузках,
// блок «Служебки». Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).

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

vi.mock('./r2.service.js', () => ({
  r2Service: { isEnabledAsync: vi.fn(async () => false), generateDownloadUrl: vi.fn() },
}));
// Черновики служебок — с пустым составом: файлы корректировок здесь не участвуют.
vi.mock('./timesheet-approval-employees-snapshot.service.js', () => ({
  listVisibleApprovalEmployees: vi.fn(async () => []),
}));

import { createAttachmentRecord, findOrCreateDraftApproval } from './timesheet-approval-attachments.service.js';
import {
  countPeriodMemos,
  findOverlappingOwnerApprovals,
  listOverlappingPeriodAttachments,
  listTimesheetMemoGroups,
} from './timesheet-approval-period-memos.service.js';

const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const HR = '00000000-0000-0000-0000-0000000000a1';
const DEPT = '0b24809e-0000-4000-8000-000000000001';
const OTHER_DEPT = '0b24809e-0000-4000-8000-000000000002';
const MANAGER = 1001;

let nextDoc = 0;
const approval = async (over: { dept?: string | null; manager?: number | null; start: string; end: string; status?: string; unlocked?: string | null }) => {
  const { rows } = await run(
    `INSERT INTO timesheet_approvals (department_id, manager_employee_id, start_date, end_date, status, unlocked_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [over.dept ?? null, over.manager ?? null, over.start, over.end, over.status ?? 'draft', over.unlocked ?? null],
  );
  return Number(rows[0].id);
};
const memo = async (approvalId: number, fileName = `служебка-${++nextDoc}.pdf`) => {
  const { rows } = await run(
    `INSERT INTO documents (category, file_name, file_size, mime_type, r2_key, uploaded_by)
     VALUES ('timesheet_weekend_confirmation', $1, 100, 'application/pdf', $2, $3) RETURNING id`,
    [fileName, `documents/timesheet-approvals/${approvalId}/${fileName}`, HR],
  );
  await run(
    `INSERT INTO document_links (document_id, entity_type, entity_id, purpose) VALUES ($1, 'timesheet_approval', $2, 'weekend_confirmation')`,
    [rows[0].id, String(approvalId)],
  );
  return Number(rows[0].id);
};
const memoCount = async (): Promise<number> =>
  Number((await run(`SELECT COUNT(*)::int AS n FROM document_links WHERE entity_type = 'timesheet_approval'`)).rows[0].n);

const deptOwner = { departmentId: DEPT, managerEmployeeId: null };

describe.skipIf(!PG_URL)('служебки табеля по периоду на PostgreSQL', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS document_links, documents, timesheet_approval_employees, employee_timesheet_view_access,
        employee_direct_reports, timesheet_approvals, org_departments, employees, user_profiles CASCADE;
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text, employee_id bigint);
      CREATE TABLE employees (id bigint PRIMARY KEY, full_name text, position_id uuid);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text);
      CREATE TABLE timesheet_approvals (
        id BIGSERIAL PRIMARY KEY,
        department_id uuid,
        manager_employee_id bigint,
        start_date date NOT NULL,
        end_date date NOT NULL,
        status text NOT NULL,
        submitted_by uuid,
        unlocked_at timestamptz,
        updated_at timestamptz
      );
      CREATE TABLE documents (
        id BIGSERIAL PRIMARY KEY,
        employee_id bigint,
        leave_request_id bigint,
        category text NOT NULL,
        file_name text NOT NULL,
        file_size integer NOT NULL,
        mime_type text NOT NULL,
        r2_key text NOT NULL,
        uploaded_by uuid NOT NULL REFERENCES user_profiles(id),
        sha256 text,
        deleted_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE document_links (
        id BIGSERIAL PRIMARY KEY,
        document_id bigint NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        entity_type text NOT NULL,
        entity_id text NOT NULL,
        purpose text
      );
      CREATE TABLE employee_direct_reports (
        id BIGSERIAL PRIMARY KEY,
        subordinate_employee_id bigint NOT NULL,
        manager_employee_id bigint NOT NULL,
        assigned_at timestamptz NOT NULL DEFAULT now(),
        unassigned_at timestamptz,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE employee_timesheet_view_access (viewer_employee_id bigint NOT NULL, employee_id bigint NOT NULL);
      CREATE TABLE timesheet_approval_employees (approval_id bigint NOT NULL, employee_id bigint NOT NULL, full_name text);
    `);
    await run(`INSERT INTO user_profiles (id, full_name) VALUES ($1, 'Андрусевич А.Р.')`, [HR]);
    await run(`INSERT INTO employees (id, full_name) VALUES ($1, 'Владимиров И.И.'), (1697, 'Спичак Ю.В.'), (46, 'Абдурахманов Б.Х.'), (7, 'Пахомов')`, [MANAGER]);
    await run(`INSERT INTO org_departments (id, name) VALUES ($1, 'ЛИНИЯ-Общестрой'), ($2, 'Другой отдел')`, [DEPT, OTHER_DEPT]);
  });

  beforeEach(async () => {
    await run('TRUNCATE document_links, documents, timesheet_approvals, employee_direct_reports, employee_timesheet_view_access, timesheet_approval_employees RESTART IDENTITY CASCADE');
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  describe('«Весь месяц» ↔ половины', () => {
    const seed = async () => {
      const first = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-15' });
      const second = await approval({ dept: DEPT, start: '2026-11-16', end: '2026-11-30' });
      const month = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-30' });
      const other = await approval({ dept: OTHER_DEPT, start: '2026-11-01', end: '2026-11-15' });
      const m1 = await memo(first, '1. Служебка 04_07_08.pdf');
      const m2 = await memo(first, '2. Служебка 14_15.pdf');
      const m3 = await memo(second, '3. Служебка 21_22.pdf');
      const m4 = await memo(second, '4. Служебка 28_29.pdf');
      const m5 = await memo(month, 'Служебка на месяц.pdf');
      await memo(other, 'Чужой отдел.pdf');
      return { first, second, month, m1, m2, m3, m4, m5 };
    };

    const listFor = async (start: string, end: string) => {
      const approvals = await findOverlappingOwnerApprovals(deptOwner, start, end);
      const list = await listOverlappingPeriodAttachments(approvals);
      return { list, count: await countPeriodMemos(approvals) };
    };

    it('месяц: служебки обеих половин и месяца, с периодом своей подачи; чужой отдел не попадает', async () => {
      const s = await seed();
      const { list, count } = await listFor('2026-11-01', '2026-11-30');
      expect(list.map(a => a.document_id).sort((a, b) => a - b)).toEqual([s.m1, s.m2, s.m3, s.m4, s.m5]);
      expect(count).toBe(list.length);
      const byDoc = new Map(list.map(a => [a.document_id, a] as const));
      expect(byDoc.get(s.m1)).toMatchObject({ approval_id: s.first, approval_start_date: '2026-11-01', approval_end_date: '2026-11-15' });
      expect(byDoc.get(s.m3)).toMatchObject({ approval_id: s.second, approval_start_date: '2026-11-16', approval_end_date: '2026-11-30' });
      expect(byDoc.get(s.m5)).toMatchObject({ approval_id: s.month, approval_end_date: '2026-11-30' });
    });

    it('половина: свои служебки и служебки месяца, без другой половины; счётчик = список', async () => {
      const s = await seed();
      const firstHalf = await listFor('2026-11-01', '2026-11-15');
      expect(firstHalf.list.map(a => a.document_id).sort((a, b) => a - b)).toEqual([s.m1, s.m2, s.m5]);
      expect(firstHalf.count).toBe(3);
      const secondHalf = await listFor('2026-11-16', '2026-11-30');
      expect(secondHalf.list.map(a => a.document_id).sort((a, b) => a - b)).toEqual([s.m3, s.m4, s.m5]);
      expect(secondHalf.count).toBe(3);
    });

    it('личный табель руководителя: только его подачи, отдел не подмешивается', async () => {
      const s = await seed();
      const p1 = await approval({ manager: MANAGER, start: '2026-11-01', end: '2026-11-15' });
      const pm = await memo(p1);
      const approvals = await findOverlappingOwnerApprovals({ departmentId: null, managerEmployeeId: MANAGER }, '2026-11-01', '2026-11-30');
      expect(approvals.map(a => a.id)).toEqual([p1]);
      const list = await listOverlappingPeriodAttachments(approvals);
      expect(list.map(a => a.document_id)).toEqual([pm]);
      expect(list.map(a => a.document_id)).not.toContain(s.m1);
    });

    it('удаление — по своей подаче: служебка согласованной половины в «Весь месяц» не удаляется', async () => {
      const first = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-15', status: 'approved' });
      const month = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-30' });
      const locked = await memo(first);
      const free = await memo(month);
      const { list } = await listFor('2026-11-01', '2026-11-30');
      const byDoc = new Map(list.map(a => [a.document_id, a] as const));
      expect(byDoc.get(locked)).toMatchObject({ deletable: false, approval_status: 'approved' });
      expect(byDoc.get(free)).toMatchObject({ deletable: true, approval_status: 'draft' });
    });

    it('подач нет — пусто и ноль', async () => {
      expect(await findOverlappingOwnerApprovals(deptOwner, '2026-11-01', '2026-11-30')).toEqual([]);
      expect(await countPeriodMemos([])).toBe(0);
    });
  });

  describe('повтор загрузки', () => {
    const upload = (approvalId: number, sha256 = 'a'.repeat(64), fileName = 'Служебка.pdf', fileSize = 100) => createAttachmentRecord({
      approvalId, fileName, fileSize, mimeType: 'application/pdf', r2Key: `k-${Math.random()}`, uploadedBy: HR, sha256,
    });

    it('тот же файл в ту же подачу дважды — одна запись, вторая загрузка возвращает первую', async () => {
      const id = await approval({ dept: DEPT, start: '2026-11-16', end: '2026-11-30' });
      const first = await upload(id);
      const second = await upload(id);
      expect(first).toMatchObject({ ok: true, created: true });
      expect(second).toMatchObject({ ok: true, created: false });
      if (first.ok && second.ok) expect(second.attachment.document_id).toBe(first.attachment.document_id);
      expect(await memoCount()).toBe(1);
    });

    it('двойной клик: две одновременные загрузки — одна запись', async () => {
      const id = await approval({ dept: DEPT, start: '2026-11-16', end: '2026-11-30' });
      const results = await Promise.all([upload(id), upload(id), upload(id)]);
      expect(results.filter(r => r.ok && r.created)).toHaveLength(1);
      expect(await memoCount()).toBe(1);
    });

    it('старая запись без хеша: то же имя и размер — копия не создаётся; другой файл — создаётся', async () => {
      const id = await approval({ dept: DEPT, start: '2026-11-16', end: '2026-11-30' });
      await memo(id, 'Служебка.pdf');
      expect(await upload(id)).toMatchObject({ ok: true, created: false });
      expect(await upload(id, 'b'.repeat(64), 'Другая.pdf')).toMatchObject({ ok: true, created: true });
      expect(await memoCount()).toBe(2);
    });

    it('тот же файл в другую подачу периода — отдельная запись', async () => {
      const half = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-15' });
      const month = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-30' });
      expect(await upload(half)).toMatchObject({ created: true });
      expect(await upload(month)).toMatchObject({ created: true });
      expect(await memoCount()).toBe(2);
    });

    it('две одновременные первые загрузки к периоду — один черновик', async () => {
      const make = () => findOrCreateDraftApproval({
        departmentId: DEPT, managerEmployeeId: null, startDate: '2026-12-01', endDate: '2026-12-15', userId: HR,
      });
      const drafts = await Promise.all([make(), make(), make(), make()]);
      expect(new Set(drafts.map(d => d.id)).size).toBe(1);
      const { rows } = await run(`SELECT COUNT(*)::int AS n FROM timesheet_approvals WHERE start_date = '2026-12-01'`);
      expect(rows[0].n).toBe(1);
    });
  });

  describe('блок «Служебки»', () => {
    it('отдел и личные табели руководителей со служебками; сотрудники руководителя — подчинённые, «Только просмотр», состав', async () => {
      const deptHalf = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-15' });
      const dm = await memo(deptHalf);
      const p1 = await approval({ manager: MANAGER, start: '2026-11-01', end: '2026-11-15' });
      const p2 = await approval({ manager: MANAGER, start: '2026-11-16', end: '2026-11-30' });
      const pm1 = await memo(p1, '1. Служебка.pdf');
      const pm3 = await memo(p2, '3. Служебка.pdf');
      await approval({ manager: 7, start: '2026-11-01', end: '2026-11-15' }); // без служебок — не показывается
      const october = await approval({ manager: 7, start: '2026-10-16', end: '2026-10-31' });
      await memo(october); // вне периода
      await run(`INSERT INTO employee_direct_reports (subordinate_employee_id, manager_employee_id, assigned_at) VALUES (7, $1, '2026-10-01')`, [MANAGER]);
      // Назначен после периода и снятый до него — не сотрудники руководителя в ноябре.
      await run(`INSERT INTO employee_direct_reports (subordinate_employee_id, manager_employee_id, assigned_at) VALUES (500, $1, '2026-12-05')`, [MANAGER]);
      await run(`INSERT INTO employee_direct_reports (subordinate_employee_id, manager_employee_id, assigned_at, unassigned_at, is_active)
                 VALUES (501, $1, '2026-01-01', '2026-10-20', false)`, [MANAGER]);
      await run(`INSERT INTO employee_timesheet_view_access (viewer_employee_id, employee_id) VALUES ($1, 1697)`, [MANAGER]);
      await run(`INSERT INTO timesheet_approval_employees (approval_id, employee_id) VALUES ($1, 46)`, [p2]);

      const groups = await listTimesheetMemoGroups({ departmentId: DEPT, startDate: '2026-11-01', endDate: '2026-11-30' });
      expect(groups.map(g => [g.kind, g.approval_id])).toEqual([['department', deptHalf], ['personal', p1], ['personal', p2]]);
      expect(groups[0]).toMatchObject({ owner_name: 'ЛИНИЯ-Общестрой', employee_ids: null });
      expect(groups[0].files.map(f => f.document_id)).toEqual([dm]);
      expect(groups[1]).toMatchObject({ owner_name: 'Владимиров И.И.', status: 'draft', start_date: '2026-11-01', end_date: '2026-11-15' });
      expect(groups[1].employee_ids).toEqual([7, 1001, 1697]);
      expect(groups[1].files.map(f => f.document_id)).toEqual([pm1]);
      expect(groups[2].employee_ids).toEqual([7, 46, 1001, 1697]);
      expect(groups[2].files.map(f => f.document_id)).toEqual([pm3]);
    });

    it('блок и счётчик считают одни служебки: файлы отдела в блоке = счётчик «Файлов табеля»', async () => {
      const a = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-15' });
      const b = await approval({ dept: DEPT, start: '2026-11-01', end: '2026-11-30' });
      await memo(a); await memo(a); await memo(b);
      const approvals = await findOverlappingOwnerApprovals(deptOwner, '2026-11-01', '2026-11-30');
      const groups = await listTimesheetMemoGroups({ departmentId: DEPT, startDate: '2026-11-01', endDate: '2026-11-30' });
      const inBlock = groups.filter(g => g.kind === 'department').reduce((n, g) => n + g.files.length, 0);
      expect(inBlock).toBe(await countPeriodMemos(approvals));
      expect(inBlock).toBe(3);
    });

    it('чтение ничего не создаёт', async () => {
      await listTimesheetMemoGroups({ departmentId: DEPT, startDate: '2026-11-01', endDate: '2026-11-30' });
      await listOverlappingPeriodAttachments(await findOverlappingOwnerApprovals(deptOwner, '2026-11-01', '2026-11-30'));
      const { rows } = await run('SELECT COUNT(*)::int AS n FROM timesheet_approvals');
      expect(rows[0].n).toBe(0);
    });
  });
});
