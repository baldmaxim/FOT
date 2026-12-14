/**
 * Учётки портала для auth (Keycloak), этап 1 — без паролей и хэшей (миграция 410, ревью 11.12.2026).
 *
 * Фиксированный набор полей: таблицы авторизации ключу не открываются, отдаётся только перечисленное в IPortalAccount.
 * Хэш пароля в запросе не выбирается — только признак has_password (bcrypt ли он).
 *
 * Состояние входа — тем же правилом, что вход в ФОТ: fot_login_block — employmentAccessColumnsSql +
 * resolveEmploymentBlock (account-status.service.ts), login_allowed — порядок проверок /auth/login и verifyPassword.
 * login_allowed — разрешение по состоянию учётки, а не аутентификация.
 *
 * Обход — курсором по неизменяемому id (ORDER BY id, id > after_id): учётка, жившая весь обход, придёт ровно один раз.
 * Для сверки исчезнувших учёток — listPortalAccountIds, весь список id одним запросом (согласованный снимок).
 */
import { query, queryOne } from '../config/postgres.js';
import { TOMBSTONE_USER_ID } from '../config/system-users.js';
import {
  employmentAccessColumnsSql,
  resolveEmploymentBlock,
  toEmploymentAccessState,
  type IEmploymentAccessRow,
} from './account-status.service.js';
import { loadAutoInactiveDepartmentIds } from './employee-inactive.service.js';

export const PORTAL_ACCOUNTS_MAX_LIMIT = 500;

export interface IPortalAccountEmployee {
  id: number;
  first_name: string | null;
  last_name: string | null;
  middle_name: string | null;
  /** Сейчас только "active" | "fired"; другие значения отдаются как есть. */
  employment_status: string | null;
  /** YYYY-MM-DD (дата из карточки, московский день). */
  dismissal_date: string | null;
  org_department_id: string | null;
  position_id: string | null;
  position_name: string | null;
}

export type PortalLoginBlock = 'EMPLOYEE_DISMISSED' | 'EMPLOYEE_INACTIVE';

export interface IPortalAccount {
  id: string;
  email: string | null;
  full_name: string | null;
  is_approved: boolean;
  is_disabled: boolean;
  /** ISO-время с поясом; null — бана нет. */
  banned_until: string | null;
  role_code: string | null;
  employee_variant: string | null;
  has_password: boolean;
  /** ФОТ не ведёт дату смены пароля — всегда null. */
  password_changed_at: null;
  updated_at: string | null;
  /** Только действующее назначение подрядчика (contractor_org_access); нет — []. */
  contractor_org_ids: string[];
  fot_login_block: PortalLoginBlock | null;
  login_allowed: boolean;
  employee: IPortalAccountEmployee | null;
}

export interface IPortalAccountsPage {
  data: IPortalAccount[];
  next_after_id: string | null;
  as_of: string;
}

export interface IPortalAccountIds {
  data: string[];
  total: number;
  as_of: string;
}

interface IPortalAccountRow extends IEmploymentAccessRow {
  id: string;
  email: string | null;
  has_profile: boolean;
  full_name: string | null;
  is_approved: boolean;
  is_disabled: boolean;
  banned_until: Date | string | null;
  is_banned: boolean;
  role_code: string | null;
  employee_variant: string | null;
  has_password: boolean;
  updated_at: Date | string | null;
  contractor_org_id: string | null;
  employee_id: number | null;
  first_name: string | null;
  last_name: string | null;
  middle_name: string | null;
  dismissal_date: string | null;
  employee_org_department_id: string | null;
  position_id: string | null;
  position_name: string | null;
  as_of: Date | string;
}

const toIso = (value: Date | string | null): string | null => {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Строка БД → строка ответа. Экспортируется для юнит-теста правила login_allowed. */
export function mapPortalAccountRow(row: IPortalAccountRow): IPortalAccount {
  const block = resolveEmploymentBlock(toEmploymentAccessState(row));
  const fotLoginBlock = (block?.code ?? null) as PortalLoginBlock | null;
  const loginAllowed = row.has_profile === true
    && row.role_code != null
    && row.is_approved === true
    && row.is_disabled !== true
    && row.is_banned !== true
    && fotLoginBlock === null;
  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    is_approved: row.is_approved === true,
    is_disabled: row.is_disabled === true,
    banned_until: toIso(row.banned_until),
    role_code: row.role_code,
    employee_variant: row.employee_variant,
    has_password: row.has_password === true,
    password_changed_at: null,
    updated_at: toIso(row.updated_at),
    contractor_org_ids: row.contractor_org_id ? [row.contractor_org_id] : [],
    fot_login_block: fotLoginBlock,
    login_allowed: loginAllowed,
    employee: row.employee_id == null ? null : {
      id: Number(row.employee_id),
      first_name: row.first_name,
      last_name: row.last_name,
      middle_name: row.middle_name,
      employment_status: row.employment_status,
      dismissal_date: row.dismissal_date,
      org_department_id: row.employee_org_department_id,
      position_id: row.position_id,
      position_name: row.position_name,
    },
  };
}

/**
 * Общий SELECT учётки: выдача этапа 1 и проверка пароля этапа 2 считают состояние входа одним запросом и одним правилом
 * (mapPortalAccountRow). password_hash выбирается только для проверки пароля и наружу не уходит.
 */
function portalAccountSelectSql(accessColumns: string, withPasswordHash = false): string {
  return `SELECT u.id::text AS id,
            u.email,
            (up.id IS NOT NULL) AS has_profile,
            up.full_name,
            COALESCE(up.is_approved, false) AS is_approved,
            COALESCE(u.is_disabled, false) AS is_disabled,
            u.banned_until,
            COALESCE(u.banned_until > now(), false) AS is_banned,
            sr.code AS role_code,
            sr.employee_variant,
            COALESCE(u.password_hash ~ '^\\$2[aby]\\$', false) AS has_password,
            GREATEST(u.updated_at, up.updated_at, e.updated_at, coa.created_at) AS updated_at,
            coa.org_department_id::text AS contractor_org_id,
            e.id AS employee_id,
            e.first_name,
            e.last_name,
            e.middle_name,
            ${accessColumns},
            to_char(e.dismissal_date, 'YYYY-MM-DD') AS dismissal_date,
            e.org_department_id::text AS employee_org_department_id,
            e.position_id::text AS position_id,
            p.name AS position_name,
            now() AS as_of${withPasswordHash ? ',\n            u.password_hash' : ''}
       FROM app_auth.users u
       LEFT JOIN user_profiles up ON up.id = u.id
       LEFT JOIN system_roles sr ON sr.id = up.system_role_id
       LEFT JOIN employees e ON e.id = up.employee_id
       LEFT JOIN positions p ON p.id = e.position_id
       LEFT JOIN contractor_org_access coa ON coa.user_id = u.id
`;
}

/** Страница учёток: id > afterId, по возрастанию id, не больше limit; надгробие не отдаётся. */
export async function listPortalAccounts(input: { afterId: string | null; limit: number }): Promise<IPortalAccountsPage> {
  const limit = Math.min(Math.max(Math.trunc(input.limit), 1), PORTAL_ACCOUNTS_MAX_LIMIT);
  const params: unknown[] = [TOMBSTONE_USER_ID, input.afterId, limit + 1];
  const accessColumns = employmentAccessColumnsSql(params, await loadAutoInactiveDepartmentIds());
  const rows = await query<IPortalAccountRow>(
    `${portalAccountSelectSql(accessColumns)}
      WHERE u.id <> $1::uuid
        AND ($2::uuid IS NULL OR u.id > $2::uuid)
      ORDER BY u.id
      LIMIT $3`,
    params,
  );
  const page = rows.slice(0, limit);
  const asOf = toIso(rows[0]?.as_of ?? null) ?? new Date().toISOString();
  return {
    data: page.map(mapPortalAccountRow),
    next_after_id: rows.length > limit ? page[page.length - 1].id : null,
    as_of: asOf,
  };
}

export interface IPortalAccountCredentials {
  account: IPortalAccount;
  /** Только для bcrypt.compare в portal-password-verify.service.ts — никуда не отдаётся и не логируется. */
  passwordHash: string | null;
}

/** Учётка с хэшем пароля для проверки пароля (этап 2); надгробие и несуществующая — null. */
export async function loadPortalAccountForPasswordCheck(id: string): Promise<IPortalAccountCredentials | null> {
  const params: unknown[] = [TOMBSTONE_USER_ID, id];
  const accessColumns = employmentAccessColumnsSql(params, await loadAutoInactiveDepartmentIds());
  const row = await queryOne<IPortalAccountRow & { password_hash: string | null }>(
    `${portalAccountSelectSql(accessColumns, true)}
      WHERE u.id <> $1::uuid
        AND u.id = $2::uuid`,
    params,
  );
  if (!row) return null;
  return { account: mapPortalAccountRow(row), passwordHash: row.password_hash };
}

/** Все id учёток (кроме надгробия) одним запросом — согласованный снимок для сверки исчезнувших учёток. */
export async function listPortalAccountIds(): Promise<IPortalAccountIds> {
  const row = await queryOne<{ ids: string[] | null; as_of: Date | string }>(
    `SELECT COALESCE(array_agg(u.id::text ORDER BY u.id), '{}'::text[]) AS ids, now() AS as_of
       FROM app_auth.users u
      WHERE u.id <> $1::uuid`,
    [TOMBSTONE_USER_ID],
  );
  const ids = row?.ids ?? [];
  return { data: ids, total: ids.length, as_of: toIso(row?.as_of ?? null) ?? new Date().toISOString() };
}
