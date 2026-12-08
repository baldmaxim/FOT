import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Бланк приёма (миграция 399) на настоящем PostgreSQL: «Принял оффер» → бланк, повторы без дублей, маршрут
// (отправка → возврат → согласование → «Оформлен»), охват видимости, вырезание зарплаты для ИТ, напоминание
// накануне (МСК при UTC), отмена при уходе кандидата. Миграция 399 применяется целиком из docs/migrations.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД; таблицы — в своей схеме (search_path).

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'hiring_onboarding_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, options: '-c search_path=hiring_onboarding_pg_test', max: 6 })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pg.pool!.connect();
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

const push = vi.hoisted(() => ({ send: vi.fn(async () => []) }));
vi.mock('./push.service.js', () => ({ pushService: { sendGenericNotification: push.send } }));

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  approveOnboardingForm,
  cancelOnboardingForCandidate,
  cancelOnboardingForm,
  completeOnboardingForm,
  createOnboardingFromCandidate,
  OnboardingError,
  returnOnboardingForm,
  saveOnboardingDraft,
  submitOnboardingForm,
} from './hiring-onboarding-actions.service.js';
import { resolveOnboardingScope } from './hiring-onboarding-access.service.js';
import { runOnboardingReminders } from './hiring-onboarding-reminder.service.js';
import {
  canViewForm,
  loadOnboardingForm,
  redactOnboardingForm,
  resolveOnboardingCaps,
  type IOnboardingActor,
} from './hiring-onboarding.service.js';

const HR_DEPT = '00000000-0000-4000-8000-0000000000d1';
const IT_DEPT = '00000000-0000-4000-8000-0000000000d2';
const PTO_DEPT = '00000000-0000-4000-8000-0000000000d3';

const userId = (employeeId: number): string => `00000000-0000-4000-8000-${String(employeeId).padStart(12, '0')}`;

const HR_HEAD = 2502;   // руководитель ОУП (отдел кадров)
const HR_CLERK = 148;   // кадровик того же отдела
const RECRUITER = 300;  // рекрутер (создатель бланка), вне отдела кадров
const MANAGER = 400;    // руководитель нового сотрудника
const IT = 1122;        // ИТ с галочкой
const OUTSIDER = 500;   // никто

const q = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const actor = (employeeId: number, extra: Partial<IOnboardingActor> = {}): IOnboardingActor => ({
  userId: userId(employeeId),
  employeeId,
  isAdmin: false,
  scope: null,
  isHrHead: employeeId === HR_HEAD,
  canManageHiring: employeeId === HR_HEAD,
  ...extra,
});

const resetSchema = async (): Promise<void> => {
  await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await q(`CREATE SCHEMA ${SCHEMA}`);
  await q(`
    CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid, name text, is_active boolean DEFAULT true);
    CREATE TABLE positions (id serial PRIMARY KEY, name text NOT NULL);
    CREATE TABLE employees (
      id integer PRIMARY KEY, full_name text, position_id integer, org_department_id uuid,
      employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false);
    CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text, employee_id integer, is_approved boolean DEFAULT true);
    CREATE TABLE hiring_requests (
      id bigserial PRIMARY KEY, author_user_id uuid, author_employee_id integer, department_id uuid,
      position_title text NOT NULL);
    CREATE TABLE hiring_candidates (
      id bigserial PRIMARY KEY, request_id bigint NOT NULL REFERENCES hiring_requests(id) ON DELETE CASCADE,
      full_name text NOT NULL, status text NOT NULL DEFAULT 'offer', approved_by uuid, updated_at timestamptz DEFAULT now());
    CREATE TABLE hiring_request_events (
      id bigserial PRIMARY KEY, request_id bigint, author_user_id uuid NOT NULL, kind text, body text,
      created_at timestamptz DEFAULT now());
    CREATE TABLE notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, type text, title text, body text,
      metadata jsonb, is_read boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE system_settings (key text PRIMARY KEY, value text, description text);
    CREATE TABLE access_pages (
      key text PRIMARY KEY, label text, group_code text, group_label text, area text, surface text,
      supports_edit boolean, requires_data_scope boolean, requires_employee_variant boolean,
      sort_order integer, is_active boolean, is_system boolean);
    CREATE TABLE employee_staff_tab_access (
      employee_id integer NOT NULL, tab text NOT NULL, created_by uuid, PRIMARY KEY (employee_id, tab),
      CONSTRAINT employee_staff_tab_access_tab_check CHECK (tab IN ('dormitory', 'deductions')));
  `);
  // Миграция ссылается на public.* — подменяем на свою схему.
  const migration = await readFile(
    path.resolve(__dirname, '../../../docs/migrations/399_hiring_onboarding_telegram.sql'), 'utf-8',
  );
  await q(migration.replace(/public\./g, `${SCHEMA}.`));
  // Повтор миграции ничего не ломает.
  await q(migration.replace(/public\./g, `${SCHEMA}.`));
};

const seed = async (): Promise<void> => {
  await q(`INSERT INTO org_departments (id, name) VALUES ($1, 'Отдел по управлению персоналом'), ($2, 'ИТ'), ($3, 'Отдел ПТО')`,
    [HR_DEPT, IT_DEPT, PTO_DEPT]);
  await q(`INSERT INTO positions (id, name) VALUES (1, 'Руководитель отдела по управлению персоналом'), (2, 'Специалист'), (3, 'Начальник ПТО')`);
  const people: Array<[number, string, number, string]> = [
    [HR_HEAD, 'Фетисова Александра Александровна', 1, HR_DEPT],
    [HR_CLERK, 'Андрусевич Алина Романовна', 2, HR_DEPT],
    [RECRUITER, 'Рекрутер Роман', 2, IT_DEPT],
    [MANAGER, 'Петров Пётр Петрович', 3, PTO_DEPT],
    [IT, 'Медников Роман Сергеевич', 2, IT_DEPT],
    [OUTSIDER, 'Посторонний Павел', 2, PTO_DEPT],
  ];
  for (const [id, name, position, dept] of people) {
    await q(`INSERT INTO employees (id, full_name, position_id, org_department_id) VALUES ($1, $2, $3, $4)`, [id, name, position, dept]);
    await q(`INSERT INTO user_profiles (id, full_name, employee_id) VALUES ($1, $2, $3)`, [userId(id), name, id]);
  }
  await q(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES ($1, 'onboarding')`, [IT]);
  await q(`UPDATE system_settings SET value = 'true' WHERE key = 'hiring_onboarding_enabled'`);
};

let candidateSeq = 0;
const addCandidate = async (): Promise<number> => {
  const [request] = await q(
    `INSERT INTO hiring_requests (author_user_id, department_id, position_title) VALUES ($1, $2, 'Инженер ПТО') RETURNING id`,
    [userId(MANAGER), PTO_DEPT],
  );
  candidateSeq += 1;
  const [candidate] = await q(
    `INSERT INTO hiring_candidates (request_id, full_name) VALUES ($1, $2) RETURNING id`,
    [request.id, `Кандидат Номер${candidateSeq} Иванович`],
  );
  return Number(candidate.id);
};

const notificationsOf = async (employeeId: number, type?: string) => q(
  `SELECT type, title, body, metadata FROM notifications WHERE user_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY created_at`,
  type ? [userId(employeeId), type] : [userId(employeeId)],
);

const create = (candidateId: number, startDate = '2027-01-20', managerEmployeeId = MANAGER) => createOnboardingFromCandidate({
  candidateId, startDate, managerUserId: userId(managerEmployeeId), actorUserId: userId(RECRUITER),
});

const FILLED = {
  contract_type: 'labor', reports_to: 'Петров П.П.', schedule_type: '5_2_holidays', work_time_from: '09:00',
  work_time_to: '18:00', work_place_type: 'office', probation_type: '3m', salary_probation: '90000',
  salary_main: '110000.55', salary_base_part: '80000', salary_bonus_part: '30000.55',
};

const fillAndSubmit = async (formId: number): Promise<void> => {
  const form = await loadOnboardingForm(formId);
  await saveOnboardingDraft(formId, actor(MANAGER), form!.version, FILLED);
  const saved = await loadOnboardingForm(formId);
  await submitOnboardingForm(formId, actor(MANAGER), saved!.version);
};

describe.skipIf(!PG_URL)('бланк приёма на PostgreSQL', () => {
  beforeAll(async () => {
    await resetSchema();
    await seed();
  });

  beforeEach(() => {
    push.send.mockClear();
  });

  afterAll(async () => {
    if (pg.pool) {
      await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pg.pool.end();
    }
  });

  it('«Принял оффер»: кандидат «Принят», снимки в бланке, событие заявки, уведомление руководителю', async () => {
    const candidateId = await addCandidate();
    const result = await create(candidateId);
    expect(result.changed).toBe(true);
    const form = await loadOnboardingForm(result.formId);
    expect(form).toMatchObject({
      status: 'awaiting_manager', start_date: '2027-01-20', position_title: 'Инженер ПТО',
      department_name: 'Отдел ПТО', reports_to: 'Петров Пётр Петрович', manager_user_id: userId(MANAGER),
    });
    const [candidate] = await q(`SELECT status FROM hiring_candidates WHERE id = $1`, [candidateId]);
    expect(candidate.status).toBe('accepted');
    const events = await q(`SELECT kind FROM hiring_request_events WHERE body LIKE '%принял оффер%'`);
    expect(events.length).toBeGreaterThan(0);
    const fill = await notificationsOf(MANAGER, 'hiring_onboarding_fill');
    expect(fill.at(-1)?.metadata).toMatchObject({ formId: result.formId, path: `/employee/onboarding?form=${result.formId}` });
  });

  it('повтор с теми же данными — тот же бланк без нового уведомления; другие данные — 409', async () => {
    const candidateId = await addCandidate();
    const first = await create(candidateId);
    const before = (await notificationsOf(MANAGER, 'hiring_onboarding_fill')).length;
    const again = await create(candidateId);
    expect(again).toMatchObject({ formId: first.formId, changed: false });
    expect((await notificationsOf(MANAGER, 'hiring_onboarding_fill')).length).toBe(before);
    await expect(create(candidateId, '2027-01-21')).rejects.toMatchObject({ status: 409 });
    // Параллельные двойные клики — один бланк.
    const parallelCandidate = await addCandidate();
    const results = await Promise.all([create(parallelCandidate), create(parallelCandidate), create(parallelCandidate)]);
    expect(new Set(results.map(r => r.formId)).size).toBe(1);
    const [count] = await q(`SELECT count(*)::int AS n FROM hiring_onboarding_forms WHERE candidate_id = $1`, [parallelCandidate]);
    expect(count.n).toBe(1);
  });

  it('руководитель без доступа в FOT — 400, бланк не создаётся', async () => {
    const candidateId = await addCandidate();
    await q(`UPDATE user_profiles SET is_approved = false WHERE id = $1`, [userId(OUTSIDER)]);
    await expect(create(candidateId, '2027-01-20', OUTSIDER)).rejects.toMatchObject({ status: 400 });
    await q(`UPDATE user_profiles SET is_approved = true WHERE id = $1`, [userId(OUTSIDER)]);
    const [count] = await q(`SELECT count(*)::int AS n FROM hiring_onboarding_forms WHERE candidate_id = $1`, [candidateId]);
    expect(count.n).toBe(0);
  });

  it('черновик: чужое окно (старая версия) — 409, суммы до копейки, смена даты — в истории', async () => {
    const { formId } = await create(await addCandidate());
    const form = (await loadOnboardingForm(formId))!;
    await saveOnboardingDraft(formId, actor(MANAGER), form.version, { salary_main: '150000.5', start_date: '2027-01-25' });
    await expect(saveOnboardingDraft(formId, actor(MANAGER), form.version, { salary_main: '1' }))
      .rejects.toMatchObject({ status: 409, data: { code: 'stale' } });
    const saved = (await loadOnboardingForm(formId))!;
    expect(saved.salary_main).toBe('150000.50');
    expect(saved.start_date).toBe('2027-01-25');
    const [event] = await q(`SELECT body FROM hiring_onboarding_events WHERE form_id = $1 AND kind = 'date_changed'`, [formId]);
    expect(event.body).toBe('Дата выхода: 20.01.2027 → 25.01.2027');
    // Не руководитель бланка — 403.
    await expect(saveOnboardingDraft(formId, actor(OUTSIDER), saved.version, { lunch_text: 'x' })).rejects.toMatchObject({ status: 403 });
  });

  it('маршрут: недозаполненный — 400 со списком; отправка, повтор, возврат, согласование, «Оформлен»', async () => {
    const { formId } = await create(await addCandidate());
    const empty = (await loadOnboardingForm(formId))!;
    const missing = await submitOnboardingForm(formId, actor(MANAGER), empty.version).catch((err: OnboardingError) => err);
    expect(missing).toBeInstanceOf(OnboardingError);
    expect((missing as OnboardingError).data.missing).toEqual(expect.arrayContaining(['2. Характер договора', '11. Зарплата на основной период']));

    await fillAndSubmit(formId);
    expect((await loadOnboardingForm(formId))!.status).toBe('submitted');
    expect((await notificationsOf(HR_HEAD, 'hiring_onboarding_submitted')).length).toBeGreaterThan(0);
    expect((await submitOnboardingForm(formId, actor(MANAGER), null)).changed).toBe(false);

    // Возврат — только руководитель ОУП/админ.
    await expect(returnOnboardingForm(formId, actor(OUTSIDER), 'нет')).rejects.toMatchObject({ status: 403 });
    await returnOnboardingForm(formId, actor(HR_HEAD), 'Уточните график');
    const returned = await notificationsOf(MANAGER, 'hiring_onboarding_returned');
    expect(returned.at(-1)?.body).toContain('Уточните график');
    expect(JSON.stringify(returned.at(-1)?.metadata.telegram)).not.toContain('Уточните');
    expect((await returnOnboardingForm(formId, actor(HR_HEAD), 'Уточните график')).changed).toBe(false);

    const again = (await loadOnboardingForm(formId))!;
    await submitOnboardingForm(formId, actor(MANAGER), again.version);
    // Ответственный — только из отдела кадров.
    await expect(approveOnboardingForm(formId, actor(HR_HEAD), userId(OUTSIDER))).rejects.toMatchObject({ status: 400 });
    await approveOnboardingForm(formId, actor(HR_HEAD), userId(HR_CLERK));
    expect((await approveOnboardingForm(formId, actor(HR_HEAD), userId(HR_CLERK))).changed).toBe(false);
    expect((await notificationsOf(HR_CLERK, 'hiring_onboarding_assigned')).length).toBeGreaterThan(0);

    // «Оформлен» — ответственный; руководитель бланка не может.
    await expect(completeOnboardingForm(formId, actor(MANAGER))).rejects.toMatchObject({ status: 403 });
    await completeOnboardingForm(formId, actor(HR_CLERK));
    expect((await completeOnboardingForm(formId, actor(HR_CLERK))).changed).toBe(false);
    // Оформленный не отменяется.
    await expect(cancelOnboardingForm(formId, actor(HR_HEAD), null)).rejects.toMatchObject({ status: 409 });
    const kinds = (await q(`SELECT kind FROM hiring_onboarding_events WHERE form_id = $1 ORDER BY id`, [formId])).map(r => r.kind);
    expect(kinds).toEqual(['created', 'submitted', 'returned', 'submitted', 'approved', 'completed']);
  });

  it('видимость: отдел кадров и кадровый админ — всё, ИТ — без зарплаты, участник — свои, посторонний — нет, флаг выключен — никто', async () => {
    const { formId } = await create(await addCandidate());
    await fillAndSubmit(formId);
    const form = (await loadOnboardingForm(formId))!;
    const scopeOf = (employeeId: number, extra: { isAdmin?: boolean; roleCode?: string } = {}) => resolveOnboardingScope({
      userId: userId(employeeId), employeeId, isAdmin: extra.isAdmin ?? false, roleCode: extra.roleCode ?? 'office',
    });

    expect(await scopeOf(HR_CLERK, { roleCode: 'hr' })).toBe('full');
    expect(await scopeOf(OUTSIDER, { roleCode: 'hr_admin' })).toBe('full');
    expect(await scopeOf(IT)).toBe('it');
    expect(await scopeOf(MANAGER)).toBe('participant');
    expect(await scopeOf(OUTSIDER)).toBeNull();

    const itActor = actor(IT, { scope: 'it' });
    const caps = resolveOnboardingCaps(itActor, form);
    expect(canViewForm(itActor, form)).toBe(true);
    expect(caps.can_see_salary).toBe(false);
    const redacted = redactOnboardingForm(form, caps.can_see_salary);
    expect(redacted).toMatchObject({ salary_main: null, salary_probation: null, salary_base_part: null, salary_bonus_part: null, salary_hidden: true });
    expect(resolveOnboardingCaps(actor(MANAGER, { scope: 'participant' }), form).can_see_salary).toBe(true);
    expect(canViewForm(actor(OUTSIDER, { scope: 'participant' }), form)).toBe(false);

    await q(`UPDATE system_settings SET value = 'false' WHERE key = 'hiring_onboarding_enabled'`);
    expect(await scopeOf(HR_CLERK, { isAdmin: true })).toBeNull();
    await q(`UPDATE system_settings SET value = 'true' WHERE key = 'hiring_onboarding_enabled'`);
  });

  it('напоминание накануне: по Москве при UTC, только неотправленные, без дубля, новая дата — новое', async () => {
    // 15.12.2026 21:30 UTC = 16.12 00:30 МСК — до 9:00 ничего.
    const awaiting = (await create(await addCandidate(), '2026-12-17')).formId;
    const submitted = (await create(await addCandidate(), '2026-12-17')).formId;
    await fillAndSubmit(submitted);
    expect(await runOnboardingReminders(new Date('2026-12-15T21:30:00Z'))).toBe(0);

    // 16.12 06:30 UTC = 09:30 МСК: выход 17.12 — завтра.
    const sent = await runOnboardingReminders(new Date('2026-12-16T06:30:00Z'));
    expect(sent).toBe(1);
    const reminders = await notificationsOf(MANAGER, 'hiring_onboarding_reminder');
    expect(reminders.at(-1)?.metadata).toMatchObject({ formId: awaiting });
    expect(await runOnboardingReminders(new Date('2026-12-16T07:00:00Z'))).toBe(0);

    // Руководитель перенёс выход на 18.12 — 17.12 в 9:30 напомнит снова.
    const form = (await loadOnboardingForm(awaiting))!;
    await saveOnboardingDraft(awaiting, actor(MANAGER), form.version, { start_date: '2026-12-18' });
    expect(await runOnboardingReminders(new Date('2026-12-17T06:30:00Z'))).toBe(1);
  });

  it('выход завтра при создании: «заполните» сейчас, утреннее напоминание не дублирует', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z')); // 11:00 МСК 20.12
    try {
      const { formId } = await create(await addCandidate(), '2026-12-21');
      const [log] = await q(`SELECT count(*)::int AS n FROM hiring_onboarding_reminder_log WHERE form_id = $1`, [formId]);
      expect(log.n).toBe(1);
      expect(await runOnboardingReminders(new Date('2026-12-20T08:15:00Z'))).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('кандидат ушёл с «Принят» — незавершённый бланк отменяется с оповещением; оформленный остаётся', async () => {
    const candidateId = await addCandidate();
    const { formId } = await create(candidateId);
    const cancelled = await cancelOnboardingForCandidate(candidateId, userId(RECRUITER), 'Кандидат отказался', true);
    expect(cancelled?.changed).toBe(true);
    expect((await loadOnboardingForm(formId))!).toMatchObject({ status: 'cancelled', cancel_reason: 'Кандидат отказался' });
    expect((await notificationsOf(MANAGER, 'hiring_onboarding_cancelled')).length).toBeGreaterThan(0);
    expect(await cancelOnboardingForCandidate(candidateId, userId(RECRUITER), 'повтор', true)).toBeNull();
    // После отмены можно завести новый бланк тому же кандидату.
    expect((await create(candidateId)).changed).toBe(true);

    const doneCandidate = await addCandidate();
    const done = await create(doneCandidate);
    await fillAndSubmit(done.formId);
    await approveOnboardingForm(done.formId, actor(HR_HEAD), userId(HR_CLERK));
    await completeOnboardingForm(done.formId, actor(HR_CLERK));
    expect(await cancelOnboardingForCandidate(doneCandidate, userId(RECRUITER), 'поздно', true)).toBeNull();
    // Кандидата удалили насовсем — бланк остаётся документом.
    await q(`DELETE FROM hiring_candidates WHERE id = $1`, [doneCandidate]);
    expect((await loadOnboardingForm(done.formId))!).toMatchObject({ status: 'completed', candidate_id: null });
  });
});
