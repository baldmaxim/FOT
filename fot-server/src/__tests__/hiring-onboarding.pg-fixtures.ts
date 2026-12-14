/**
 * Общая подготовка PG-тестов бланка приёма (services/hiring-onboarding*.pg.test.ts): своя схема, миграции 399, 401, 408 целиком
 * из docs/migrations (дважды — повтор ничего не ломает), люди и помощники. Каждый тест-файл мокает config/postgres
 * своим пулом со своей схемой (search_path) и передаёт сюда функцию запроса.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { withTransaction } from '../config/postgres.js';
import { loadOnboardingApprover } from '../services/hiring-onboarding-access.service.js';
import {
  createOnboardingFromCandidate,
  decideOnboardingForm,
  saveOnboardingDraft,
  submitOnboardingForm,
} from '../services/hiring-onboarding-actions.service.js';
import { passOnboardingToApprover } from '../services/hiring-onboarding-review.service.js';
import { applyCandidateStatusChangeTx } from '../services/hiring-onboarding-candidate-hooks.service.js';
import { loadOnboardingForm, type IOnboardingActor, type IOnboardingForm } from '../services/hiring-onboarding.service.js';
import type { INotification } from '../services/notification.service.js';

export type Q = (sql: string, params?: unknown[]) => Promise<Array<Record<string, any>>>;

export const HR_DEPT = '00000000-0000-4000-8000-0000000000d1';
export const IT_DEPT = '00000000-0000-4000-8000-0000000000d2';
export const PTO_DEPT = '00000000-0000-4000-8000-0000000000d3';
export const BOARD_DEPT = '00000000-0000-4000-8000-0000000000d4';

export const userId = (employeeId: number): string => `00000000-0000-4000-8000-${String(employeeId).padStart(12, '0')}`;

export const HR_HEAD = 2502;      // руководитель ОУП (Фетисова) — ещё и admin, как на проде
export const HR_CLERK = 148;      // кадровик того же отдела, роль «Кадровый админ» — проверяет бланки
export const RECRUITER = 300;     // рекрутер, создатель бланка
export const ASSIGNEE = 301;      // назначен на заявку
export const FIRED_ASSIGNEE = 302; // назначен на заявку, но уволен
export const MANAGER = 400;       // руководитель нового сотрудника
export const APPROVER = 2063;     // согласующий (Чепиков)
export const DEPUTY = 2064;       // замещает согласующего
export const IT = 1122;           // ИТ с галочкой
export const OUTSIDER = 500;      // никто

export async function resetOnboardingSchema(q: Q, schema: string): Promise<void> {
  await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await q(`CREATE SCHEMA ${schema}`);
  await q(`
    CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid, name text, is_active boolean DEFAULT true);
    CREATE TABLE positions (id serial PRIMARY KEY, name text NOT NULL);
    CREATE TABLE employees (
      id integer PRIMARY KEY, full_name text, position_id integer, org_department_id uuid,
      employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false);
    CREATE TABLE system_roles (id serial PRIMARY KEY, code text NOT NULL, is_admin boolean NOT NULL DEFAULT false);
    CREATE TABLE user_profiles (
      id uuid PRIMARY KEY, full_name text, employee_id integer, is_approved boolean DEFAULT true, system_role_id integer);
    CREATE TABLE hiring_requests (
      id bigserial PRIMARY KEY, author_user_id uuid, author_employee_id integer, department_id uuid,
      stage text NOT NULL DEFAULT 'in_progress', position_title text NOT NULL);
    CREATE TABLE hiring_request_assignees (
      id bigserial PRIMARY KEY, request_id bigint NOT NULL, employee_id integer NOT NULL,
      is_primary boolean NOT NULL DEFAULT false, is_active boolean NOT NULL DEFAULT true);
    CREATE TABLE hiring_candidates (
      id bigserial PRIMARY KEY, request_id bigint NOT NULL REFERENCES hiring_requests(id) ON DELETE CASCADE,
      full_name text NOT NULL, status text NOT NULL DEFAULT 'interview', approved_by uuid,
      updated_at timestamptz DEFAULT now());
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
  // Миграции ссылаются на public.* — подменяем на свою схему; каждую — дважды (повтор ничего не ломает).
  for (const name of ['399_hiring_onboarding_telegram.sql', '401_hiring_onboarding_route.sql', '408_hiring_onboarding_hr_review.sql']) {
    const sql = (await readFile(path.resolve(__dirname, `../../../docs/migrations/${name}`), 'utf-8'))
      .replace(/public\./g, `${schema}.`);
    await q(sql);
    await q(sql);
  }
}

export async function seedOnboardingPeople(q: Q): Promise<void> {
  await q(`INSERT INTO org_departments (id, name) VALUES ($1, 'Отдел по управлению персоналом'), ($2, 'ИТ'), ($3, 'Отдел ПТО'), ($4, 'Дирекция')`,
    [HR_DEPT, IT_DEPT, PTO_DEPT, BOARD_DEPT]);
  await q(`INSERT INTO positions (id, name) VALUES (1, 'Руководитель отдела по управлению персоналом'), (2, 'Специалист'),
           (3, 'Начальник ПТО'), (4, 'Заместитель генерального директора')`);
  const people: Array<[number, string, number, string]> = [
    [HR_HEAD, 'Фетисова Александра Александровна', 1, HR_DEPT],
    [HR_CLERK, 'Андрусевич Алина Романовна', 2, HR_DEPT],
    [RECRUITER, 'Рекрутер Роман', 2, IT_DEPT],
    [ASSIGNEE, 'Назначенная Анна', 2, IT_DEPT],
    [FIRED_ASSIGNEE, 'Уволенный Ульян', 2, IT_DEPT],
    [MANAGER, 'Петров Пётр Петрович', 3, PTO_DEPT],
    [APPROVER, 'Чепиков Павел Владимирович', 4, BOARD_DEPT],
    [DEPUTY, 'Замещающий Захар', 4, BOARD_DEPT],
    [IT, 'Медников Роман Сергеевич', 2, IT_DEPT],
    [OUTSIDER, 'Посторонний Павел', 2, PTO_DEPT],
  ];
  for (const [id, name, position, dept] of people) {
    await q(`INSERT INTO employees (id, full_name, position_id, org_department_id) VALUES ($1, $2, $3, $4)`, [id, name, position, dept]);
    await q(`INSERT INTO user_profiles (id, full_name, employee_id) VALUES ($1, $2, $3)`, [userId(id), name, id]);
  }
  // Роли как на проде: Фетисова и Чепиков — admin, Андрусевич — hr_admin (проверяют бланк перед согласующим).
  await q(`INSERT INTO system_roles (id, code, is_admin) VALUES (1, 'admin', true), (2, 'hr_admin', false), (3, 'office', false)`);
  await q(`UPDATE user_profiles SET system_role_id = 3`);
  await q(`UPDATE user_profiles SET system_role_id = 1 WHERE id IN ($1, $2)`, [userId(HR_HEAD), userId(APPROVER)]);
  await q(`UPDATE user_profiles SET system_role_id = 2 WHERE id = $1`, [userId(HR_CLERK)]);
  await q(`UPDATE employees SET employment_status = 'fired' WHERE id = $1`, [FIRED_ASSIGNEE]);
  await q(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES ($1, 'onboarding')`, [IT]);
  await q(`UPDATE system_settings SET value = 'true' WHERE key = 'hiring_onboarding_enabled'`);
}

/** Действующий в БД: согласующий — по настройке, как в контроллере. */
export async function actorOf(employeeId: number, extra: Partial<IOnboardingActor> = {}): Promise<IOnboardingActor> {
  const approver = await loadOnboardingApprover();
  return {
    userId: userId(employeeId),
    employeeId,
    isAdmin: employeeId === HR_HEAD || employeeId === APPROVER,
    scope: null,
    isHrHead: employeeId === HR_HEAD,
    isHrAdmin: employeeId === HR_CLERK,
    isApprover: approver?.user_id === userId(employeeId),
    canManageHiring: employeeId === HR_HEAD,
    ...extra,
  };
}

let candidateSeq = 0;

/** Кандидат в открытой заявке; рекрутер ASSIGNEE и уволенный FIRED_ASSIGNEE назначены на неё. */
export async function addCandidate(q: Q, stage = 'in_progress'): Promise<number> {
  const [request] = await q(
    `INSERT INTO hiring_requests (author_user_id, department_id, position_title, stage) VALUES ($1, $2, 'Инженер ПТО', $3) RETURNING id`,
    [userId(MANAGER), PTO_DEPT, stage],
  );
  await q(`INSERT INTO hiring_request_assignees (request_id, employee_id) VALUES ($1, $2), ($1, $3)`,
    [request.id, ASSIGNEE, FIRED_ASSIGNEE]);
  candidateSeq += 1;
  const [candidate] = await q(
    `INSERT INTO hiring_candidates (request_id, full_name) VALUES ($1, $2) RETURNING id`,
    [request.id, `Кандидат Номер${candidateSeq} Иванович`],
  );
  return Number(candidate.id);
}

export const startOffer = (candidateId: number, startDate = '2027-01-20', managerEmployeeId = MANAGER) => createOnboardingFromCandidate({
  candidateId, startDate, managerUserId: userId(managerEmployeeId), actorUserId: userId(RECRUITER),
});

export const FILLED = {
  contract_type: 'labor', reports_to: 'Петров П.П.', schedule_type: '5_2_holidays', work_time_from: '09:00',
  work_time_to: '18:00', work_place_type: 'office', probation_type: '3m', salary_probation: '90000',
  salary_main: '110000.55', salary_base_part: '80000', salary_bonus_part: '30000.55',
};

export const form = async (formId: number): Promise<IOnboardingForm> => (await loadOnboardingForm(formId))!;

export async function fillAndSubmit(formId: number, managerEmployeeId = MANAGER): Promise<void> {
  const manager = await actorOf(managerEmployeeId);
  await saveOnboardingDraft(formId, manager, (await form(formId)).version, FILLED);
  await submitOnboardingForm(formId, manager, (await form(formId)).version);
}

/** Кадры передают бланк согласующему (по умолчанию — кадровый админ). */
export async function passToApprover(formId: number, reviewerEmployeeId = HR_CLERK): Promise<void> {
  await passOnboardingToApprover(formId, await actorOf(reviewerEmployeeId), (await form(formId)).version);
}

/** Руководитель заполнил и отправил, кадры передали — бланк у согласующего. */
export async function fillSubmitAndPass(formId: number, managerEmployeeId = MANAGER): Promise<void> {
  await fillAndSubmit(formId, managerEmployeeId);
  await passToApprover(formId);
}

export const notificationsOf = (q: Q, employeeId: number, type?: string) => q(
  `SELECT type, title, body, metadata FROM notifications WHERE user_id = $1 ${type ? 'AND type = $2' : ''} ORDER BY created_at, id`,
  type ? [userId(employeeId), type] : [userId(employeeId)],
);

export const candidateStatus = async (q: Q, candidateId: number): Promise<string> => (
  (await q(`SELECT status FROM hiring_candidates WHERE id = $1`, [candidateId]))[0].status
);

/** Как правка кандидата на доске (hiring-requests.controller): правило бланка и UPDATE — одной транзакцией. */
export const changeCandidateStatus = (candidateId: number, status: string, actorEmployeeId = RECRUITER): Promise<INotification[]> => (
  withTransaction(async (client) => {
    const sent = await applyCandidateStatusChangeTx(client, { candidateId, newStatus: status, actorUserId: userId(actorEmployeeId) });
    await client.query(`UPDATE hiring_candidates SET status = $2, updated_at = now() WHERE id = $1`, [candidateId, status]);
    return sent;
  })
);

const employeeOf = (id: string): number => Number(id.slice(-12));

/** Кому ушло уведомление вида type по бланку — номера сотрудников по возрастанию. */
export const recipientsOf = async (q: Q, formId: number, kind: string): Promise<number[]> => (
  (await q(
    `SELECT user_id::text AS user_id FROM notifications WHERE type = $1 AND metadata->>'formId' = $2 ORDER BY user_id`,
    [`hiring_onboarding_${kind}`, String(formId)],
  )).map(row => employeeOf(row.user_id))
);

export const eventKinds = async (q: Q, formId: number): Promise<string[]> => (
  (await q(`SELECT kind FROM hiring_onboarding_events WHERE form_id = $1 ORDER BY id`, [formId])).map(row => row.kind)
);

/** Бланк по маршруту до «Оффер согласован» (заполнил руководитель, передали кадры, согласовал Чепиков). */
export async function approvedForm(q: Q, startDate = '2027-01-20'): Promise<{ candidateId: number; formId: number }> {
  const candidateId = await addCandidate(q);
  const { formId } = await startOffer(candidateId, startDate);
  await fillSubmitAndPass(formId);
  await decideOnboardingForm(formId, await actorOf(APPROVER), (await form(formId)).version, 'approve');
  return { candidateId, formId };
}
