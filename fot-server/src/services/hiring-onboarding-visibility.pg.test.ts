import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Бланк приёма (миграции 399 + 401) на настоящем PostgreSQL: видимость (ИТ — с «Принял оффер», без зарплаты и
// комментариев), замена согласующего, напоминание руководителю ОУП накануне выхода, оформление по Москве при UTC,
// перенос и дата выхода, строка Telegram в транзакции действия, повтор миграций 401 и 408. Маршрут — в
// hiring-onboarding.pg.test.ts. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД; таблицы — в своей схеме.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'hiring_onboarding_visibility_pg';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  // Сессия БД в UTC — как на проде: время оформления вводят и показывают по Москве.
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      options: '-c search_path=hiring_onboarding_visibility_pg -c timezone=UTC',
      max: 6,
    })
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
const tg = vi.hoisted(() => ({ configured: false }));
vi.mock('./telegram/telegram-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./telegram/telegram-config.js')>()),
  isTelegramConfigured: () => tg.configured,
}));

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { decideOnboardingForm } from './hiring-onboarding-actions.service.js';
import { resolveOnboardingScope } from './hiring-onboarding-access.service.js';
import { dispatchOnboardingNotifications } from './hiring-onboarding-notify.service.js';
import {
  acceptOnboardingOffer,
  cancelOnboardingForm,
  changeOnboardingStartDate,
  scheduleOnboarding,
} from './hiring-onboarding-offer.service.js';
import { runHrDayBeforeReminders, runOnboardingReminders } from './hiring-onboarding-reminder.service.js';
import { addDays } from './timesheet-range.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import {
  canViewForm,
  listOnboardingEvents,
  listOnboardingForms,
  redactOnboardingEvents,
  redactOnboardingForm,
  resolveOnboardingCaps,
} from './hiring-onboarding.service.js';
import {
  actorOf,
  addCandidate,
  APPROVER,
  approvedForm,
  ASSIGNEE,
  DEPUTY,
  eventKinds,
  fillSubmitAndPass,
  form,
  HR_CLERK,
  HR_HEAD,
  IT,
  MANAGER,
  OUTSIDER,
  recipientsOf,
  RECRUITER,
  resetOnboardingSchema,
  seedOnboardingPeople,
  startOffer,
  userId,
  type Q,
} from '../__tests__/hiring-onboarding.pg-fixtures.js';

const q: Q = async (sql, params) => (await pg.pool!.query(sql, params)).rows;

const sorted = (...ids: number[]): number[] => [...ids].sort((a, b) => a - b);

const setApprover = (employeeId: number) => q(
  `UPDATE system_settings SET value = $1 WHERE key = 'hiring_onboarding_approver_employee_id'`,
  [String(employeeId)],
);

const acceptedForm = async (startDate = '2027-01-20'): Promise<{ candidateId: number; formId: number }> => {
  const result = await approvedForm(q, startDate);
  await acceptOnboardingOffer(result.formId, await actorOf(RECRUITER), (await form(result.formId)).version, startDate);
  return result;
};

const scopeOf = (employeeId: number, isAdmin = false, roleCode = 'office') => resolveOnboardingScope({
  userId: userId(employeeId), employeeId, isAdmin, roleCode,
});

describe.skipIf(!PG_URL)('бланк приёма: видимость, напоминания, время, Telegram на PostgreSQL', () => {
  beforeAll(async () => {
    await resetOnboardingSchema(q, SCHEMA);
    await seedOnboardingPeople(q);
  });

  beforeEach(() => {
    push.send.mockClear();
    tg.configured = false;
  });

  afterAll(async () => {
    if (pg.pool) {
      await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pg.pool.end();
    }
  });

  it('охват: отдел кадров, кадровый админ и согласующий — всё; ИТ — «it»; рекрутер и назначенная — участники; посторонний — нет', async () => {
    await startOffer(await addCandidate(q));
    expect(await scopeOf(HR_CLERK)).toBe('full');
    expect(await scopeOf(OUTSIDER, false, 'hr_admin')).toBe('full');
    expect(await scopeOf(APPROVER)).toBe('full');
    expect(await scopeOf(DEPUTY)).toBeNull();
    expect(await scopeOf(IT)).toBe('it');
    expect(await scopeOf(RECRUITER)).toBe('participant');
    expect(await scopeOf(ASSIGNEE)).toBe('participant');
    expect(await scopeOf(OUTSIDER)).toBeNull();

    await q(`UPDATE system_settings SET value = 'false' WHERE key = 'hiring_onboarding_enabled'`);
    expect(await scopeOf(HR_CLERK, true)).toBeNull();
    await q(`UPDATE system_settings SET value = 'true' WHERE key = 'hiring_onboarding_enabled'`);
  });

  it('ИТ: бланк виден с «Принял оффер» (и его отмена), без зарплаты и текстов комментариев; свой бланк — целиком', async () => {
    const { formId } = await approvedForm(q);
    const itActor = await actorOf(IT, { scope: 'it' });
    const inItList = async (): Promise<boolean> => (await listOnboardingForms('it', userId(IT), IT)).some(f => f.id === formId);
    expect(canViewForm(itActor, await form(formId))).toBe(false);
    expect(await inItList()).toBe(false);

    await acceptOnboardingOffer(formId, await actorOf(RECRUITER), (await form(formId)).version, '2027-01-20');
    await cancelOnboardingForm(formId, await actorOf(RECRUITER), (await form(formId)).version, 'Оклад 150 000 не устроил', 'reject');
    const cancelled = await form(formId);
    expect(canViewForm(itActor, cancelled)).toBe(true);
    expect(await inItList()).toBe(true);

    const caps = resolveOnboardingCaps(itActor, cancelled);
    expect(caps.can_see_salary).toBe(false);
    expect(redactOnboardingForm(cancelled, caps.can_see_salary)).toMatchObject({
      salary_main: null, salary_probation: null, salary_base_part: null, salary_bonus_part: null,
      cancel_reason: null, return_comment: null, salary_hidden: true,
    });
    const events = redactOnboardingEvents(await listOnboardingEvents(formId), caps.can_see_salary);
    expect(events.find(ev => ev.kind === 'cancelled')?.body).toBeNull();
    expect(JSON.stringify(events)).not.toContain('150 000');

    // ИТ — руководитель бланка: видит свой бланк до «Принял оффер» и с зарплатой (правило участника сильнее).
    const own = (await startOffer(await addCandidate(q), '2027-01-20', IT)).formId;
    const ownForm = await form(own);
    expect(canViewForm(itActor, ownForm)).toBe(true);
    expect(resolveOnboardingCaps(itActor, ownForm)).toMatchObject({ can_see_salary: true, can_edit: true });
    expect((await listOnboardingForms('it', userId(IT), IT)).some(f => f.id === own)).toBe(true);
    // Посторонний участник — не видит.
    expect(canViewForm(await actorOf(OUTSIDER, { scope: 'participant' }), ownForm)).toBe(false);
  });

  it('замена согласующего: бланк на согласовании переходит к новому (извещён), старый — 403, решает новый', async () => {
    const { formId } = await startOffer(await addCandidate(q));
    await fillSubmitAndPass(formId);
    const version = (await form(formId)).version;
    await setApprover(DEPUTY);
    try {
      // 05:00 UTC = 08:00 МСК — напоминания ОУП ещё не идут, смена согласующего — в любой час.
      expect(await runOnboardingReminders(new Date('2027-01-10T05:00:00Z'))).toBe(1);
      expect(await runOnboardingReminders(new Date('2027-01-10T05:15:00Z'))).toBe(0);
      expect(await form(formId)).toMatchObject({ status: 'submitted', approver_user_id: userId(DEPUTY), approver_name: 'Замещающий Захар' });
      expect(await recipientsOf(q, formId, 'submitted')).toEqual(sorted(APPROVER, DEPUTY));
      const [event] = await q(`SELECT body FROM hiring_onboarding_events WHERE form_id = $1 AND kind = 'approver_changed'`, [formId]);
      expect(event.body).toBe('Согласующий: Чепиков Павел Владимирович → Замещающий Захар');

      const fresh = (await form(formId)).version;
      expect(fresh).not.toBe(version);
      await expect(decideOnboardingForm(formId, await actorOf(APPROVER), fresh, 'approve')).rejects.toMatchObject({ status: 403 });
      await decideOnboardingForm(formId, await actorOf(DEPUTY), fresh, 'approve');
      expect(await form(formId)).toMatchObject({ status: 'approved', decided_by: userId(DEPUTY) });
    } finally {
      await setApprover(APPROVER);
    }
  });

  it('оформление по Москве при UTC: 10:00 МСК = 07:00 UTC; прошлое, позже выхода — 400; перенос из двух вкладок — 409', async () => {
    const { formId } = await acceptedForm('2027-01-20');
    const hrHead = await actorOf(HR_HEAD);
    const version = (await form(formId)).version;
    await expect(scheduleOnboarding(formId, hrHead, version, { responsibleUserId: userId(HR_CLERK), date: '2026-01-10', time: '10:00' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(scheduleOnboarding(formId, hrHead, version, { responsibleUserId: userId(HR_CLERK), date: '2027-01-21', time: '10:00' }))
      .rejects.toMatchObject({ status: 400 });

    await scheduleOnboarding(formId, hrHead, version, { responsibleUserId: userId(HR_CLERK), date: '2027-01-19', time: '10:00' });
    const [stored] = await q(`SELECT onboarding_at = '2027-01-19T07:00:00Z'::timestamptz AS ok FROM hiring_onboarding_forms WHERE id = $1`, [formId]);
    expect(stored.ok).toBe(true);
    expect((await form(formId)).onboarding_at).toBe('2027-01-19 10:00');

    // Две вкладки с одной версией: первая переносит, вторая — 409.
    const tab = (await form(formId)).version;
    await scheduleOnboarding(formId, hrHead, tab, { responsibleUserId: userId(HR_CLERK), date: '2027-01-19', time: '14:30' });
    await expect(scheduleOnboarding(formId, hrHead, tab, { responsibleUserId: userId(HR_CLERK), date: '2027-01-18', time: '09:00' }))
      .rejects.toMatchObject({ status: 409, data: { code: 'stale' } });
    expect(await recipientsOf(q, formId, 'rescheduled')).toEqual(sorted(HR_CLERK, RECRUITER, ASSIGNEE, IT));

    // Замена кадровика: новому — «назначено», прежнему — «снято».
    await scheduleOnboarding(formId, hrHead, (await form(formId)).version, { responsibleUserId: userId(HR_HEAD), date: '2027-01-19', time: '14:30' });
    expect(await recipientsOf(q, formId, 'unassigned')).toEqual([HR_CLERK]);
    expect(await recipientsOf(q, formId, 'assigned')).toEqual([HR_CLERK]); // себе не шлём: назначил сам руководитель ОУП
    expect((await eventKinds(q, formId)).slice(-3)).toEqual(['scheduled', 'rescheduled', 'responsible_changed']);
  });

  it('дата выхода после «Принял оффер»: раньше оформления — 400; иначе — руководителю, ОУП, кадровику и ИТ', async () => {
    const { formId } = await acceptedForm('2027-01-20');
    const recruiter = await actorOf(RECRUITER);
    await expect(changeOnboardingStartDate(formId, await actorOf(MANAGER), (await form(formId)).version, '2027-01-22'))
      .rejects.toMatchObject({ status: 403 });
    await scheduleOnboarding(formId, await actorOf(HR_HEAD), (await form(formId)).version,
      { responsibleUserId: userId(HR_CLERK), date: '2027-01-19', time: '10:00' });
    await expect(changeOnboardingStartDate(formId, recruiter, (await form(formId)).version, '2027-01-18'))
      .rejects.toMatchObject({ status: 400 });
    await changeOnboardingStartDate(formId, recruiter, (await form(formId)).version, '2027-01-22');
    expect((await changeOnboardingStartDate(formId, recruiter, 'старая', '2027-01-22')).changed).toBe(false);
    expect((await form(formId)).start_date).toBe('2027-01-22');
    expect(await recipientsOf(q, formId, 'start_date_changed')).toEqual(sorted(HR_CLERK, MANAGER, IT, HR_HEAD));
  });

  it('накануне выхода — руководителю ОУП, если оформление не назначено: с 9:00 МСК, один раз, без ОУП ключ не занят', async () => {
    const due = (await acceptedForm('2027-06-17')).formId;
    const scheduled = (await acceptedForm('2027-06-17')).formId;
    await scheduleOnboarding(scheduled, await actorOf(HR_HEAD), (await form(scheduled)).version,
      { responsibleUserId: userId(HR_CLERK), date: '2027-06-16', time: '10:00' });

    // 16.06 05:30 UTC = 08:30 МСК — рано.
    expect(await runHrDayBeforeReminders(new Date('2027-06-16T05:30:00Z'))).toBe(0);

    // Руководителя ОУП нет — ключ не резервируется, повтор на следующем тике.
    await q(`UPDATE employees SET employment_status = 'fired' WHERE id = $1`, [HR_HEAD]);
    try {
      expect(await runHrDayBeforeReminders(new Date('2027-06-16T06:30:00Z'))).toBe(0);
    } finally {
      await q(`UPDATE employees SET employment_status = 'active' WHERE id = $1`, [HR_HEAD]);
    }
    const [log] = await q(`SELECT count(*)::int AS n FROM hiring_onboarding_reminder_log WHERE form_id = $1`, [due]);
    expect(log.n).toBe(0);

    expect(await runHrDayBeforeReminders(new Date('2027-06-16T06:45:00Z'))).toBe(1);
    expect(await recipientsOf(q, due, 'hr_reminder')).toEqual([HR_HEAD]);
    expect(await recipientsOf(q, scheduled, 'hr_reminder')).toEqual([]);
    expect(await runHrDayBeforeReminders(new Date('2027-06-16T07:00:00Z'))).toBe(0);

    // Выход перенесли на 18.06 — 17.06 напомнит снова.
    await changeOnboardingStartDate(due, await actorOf(RECRUITER), (await form(due)).version, '2027-06-18');
    expect(await runHrDayBeforeReminders(new Date('2027-06-17T06:30:00Z'))).toBe(1);
  });

  it('«Принял оффер» с выходом завтра: ОУП извещён сразу, ключ «накануне» занят; без ОУП ключ не занимается', async () => {
    const tomorrow = addDays(moscowTodayIso(), 1);
    const logCount = async (formId: number): Promise<number> => (
      (await q(`SELECT count(*)::int AS n FROM hiring_onboarding_reminder_log WHERE form_id = $1`, [formId]))[0].n
    );

    const orphan = (await approvedForm(q, tomorrow)).formId;
    await q(`UPDATE employees SET employment_status = 'fired' WHERE id = $1`, [HR_HEAD]);
    try {
      await acceptOnboardingOffer(orphan, await actorOf(RECRUITER), (await form(orphan)).version, tomorrow);
    } finally {
      await q(`UPDATE employees SET employment_status = 'active' WHERE id = $1`, [HR_HEAD]);
    }
    expect(await logCount(orphan)).toBe(0);

    const soon = (await approvedForm(q, tomorrow)).formId;
    await acceptOnboardingOffer(soon, await actorOf(RECRUITER), (await form(soon)).version, tomorrow);
    expect(await logCount(soon)).toBe(1);
    expect(await recipientsOf(q, soon, 'offer_accepted')).toEqual([HR_HEAD]);
  });

  it('Telegram: строка очереди пишется в транзакции действия, без ФИО; отправка после коммита её не задваивает', async () => {
    tg.configured = true;
    await q(`INSERT INTO user_telegram_links (user_id, chat_id) VALUES ($1, 700400) ON CONFLICT DO NOTHING`, [userId(MANAGER)]);
    const candidateId = await addCandidate(q);
    const result = await startOffer(candidateId);
    const outbox = async () => q(
      `SELECT o.title, o.line, o.path FROM telegram_outbox o JOIN notifications n ON n.id = o.notification_id
        WHERE n.metadata->>'formId' = $1`,
      [String(result.formId)],
    );
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'Согласование оффера: заполните в FOT бланк заявки на приём:', path: `/staff-control/onboarding?form=${result.formId}` });
    const [candidate] = await q(`SELECT full_name FROM hiring_candidates WHERE id = $1`, [candidateId]);
    expect(rows[0].line).not.toContain(candidate.full_name.split(' ')[0]);

    await dispatchOnboardingNotifications(result.notifications);
    expect(await outbox()).toHaveLength(1);
    expect(push.send).toHaveBeenCalledTimes(1);
  });

  it('повтор миграций 401 (настройка согласующего) и 408 на живых бланках ничего не меняет', async () => {
    // 401 целиком после 408 не повторить: её CHECK не знает hr_review / hr_checked (повтор каждой миграции до
    // следующей — в фикстуре). От 401 здесь — вставка настройки согласующего: ON CONFLICT DO NOTHING.
    const migration = async (name: string): Promise<string> => (
      (await readFile(path.resolve(__dirname, `../../../docs/migrations/${name}`), 'utf-8')).replace(/public\./g, `${SCHEMA}.`)
    );
    await setApprover(DEPUTY);
    try {
      const insert = (await migration('401_hiring_onboarding_route.sql')).match(/INSERT INTO [\s\S]*?;/);
      expect(insert).not.toBeNull();
      await q(insert![0]);
      await q(await migration('408_hiring_onboarding_hr_review.sql'));
      const [setting] = await q(`SELECT value FROM system_settings WHERE key = 'hiring_onboarding_approver_employee_id'`);
      expect(setting.value).toBe(String(DEPUTY));
      const [checked] = await q(`SELECT count(*)::int AS n FROM hiring_onboarding_events WHERE kind = 'hr_checked'`);
      expect(checked.n).toBeGreaterThan(0);
    } finally {
      await setApprover(APPROVER);
    }
  });
});
