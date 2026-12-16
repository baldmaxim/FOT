import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { execute, query, queryOne, withTransaction } from '../config/postgres.js';

// Формат токена: fot_<16-hex-prefix>_<48-hex-secret>.
// Префикс хранится в открытом виде (UNIQUE-индекс для быстрого lookup),
// секрет — только в виде sha256-хеша. Энтропии 24 байт достаточно, чтобы
// SHA-256 был приемлемой защитой при утечке БД (полный токен — 192 бит).
const PREFIX_BYTES = 8;
const SECRET_BYTES = 24;
const TOKEN_RE = /^fot_([0-9a-f]{16})_([0-9a-f]{48})$/;

export interface DataApiKeyRow {
  id: string;
  name: string;
  description: string | null;
  key_prefix: string;
  key_hash: string;
  rate_limit_per_minute: number;
  /** Разрешено ли ключу подтверждать выгрузку табелей (POST .../ack) — единственный write. */
  allow_timesheet_ack: boolean;
  /** Приём увольнений из 1С (POST /payroll/dismissals) — пишет «Оплачено». */
  allow_payroll_dismissal_import: boolean;
  allow_payroll_payouts_import: boolean;
  /** Приём реестров прямых выплат ФСС из 1С (POST /payroll/fss, миграция 411). */
  allow_payroll_fss_import: boolean;
  /** Приём удержаний из 1С: займ, исп. документ, третье лицо, банк. издержки (POST /payroll/deductions, миграция 413). */
  allow_payroll_deductions_import: boolean;
  /** Табели уволенных (GET /dismissal-timesheets, миграция 415): по умолчанию выключено, включают после прогона в тестовой базе 1С. */
  allow_dismissal_timesheets: boolean;
  /** Чтение «Остатка к выплате» (GET /payroll/remainder, миграция 390) — 1С по нему платит премии. */
  allow_payroll_remainder_read: boolean;
  /** Чтение учёток портала для auth (GET /portal-accounts, миграция 410) — только вместе с allowed_ips. */
  allow_portal_accounts_read: boolean;
  /** Проверка пароля учётки для единого входа (POST /portal-accounts/verify-password, миграция 412) — только с allowed_ips. */
  allow_portal_password_verify: boolean;
  /** Разрешённые IP ключа (оба API); null — без ограничения (миграция 410). */
  allowed_ips: string[] | null;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface CreateKeyInput {
  name: string;
  description?: string | null;
  rate_limit_per_minute?: number;
  allow_timesheet_ack?: boolean;
  allow_payroll_dismissal_import?: boolean;
  allow_payroll_payouts_import?: boolean;
  allow_payroll_fss_import?: boolean;
  allow_payroll_deductions_import?: boolean;
  allow_payroll_remainder_read?: boolean;
  allow_portal_accounts_read?: boolean;
  allow_portal_password_verify?: boolean;
  allowed_ips?: string[] | null;
  expires_at?: string | null;
  created_by: string;
}

export interface CreateKeyResult {
  id: string;
  plaintext_token: string;
  prefix: string;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function generateRawToken(): { plaintext_token: string; prefix: string; secret: string } {
  const prefix = crypto.randomBytes(PREFIX_BYTES).toString('hex');
  const secret = crypto.randomBytes(SECRET_BYTES).toString('hex');
  return {
    plaintext_token: `fot_${prefix}_${secret}`,
    prefix,
    secret,
  };
}

export function parseToken(raw: string): { prefix: string; secret: string } | null {
  const match = TOKEN_RE.exec(raw.trim());
  if (!match) return null;
  return { prefix: match[1], secret: match[2] };
}

export function hashSecret(secret: string): string {
  return sha256Hex(secret);
}

/**
 * Права на учётки портала (410), проверку пароля (412) и разрешённые IP (410) — тоже через to_jsonb: до миграции права
 * false, адресов нет (без ограничения), как у всех ключей раньше.
 */
const PORTAL_COLS =
  "COALESCE((to_jsonb(data_api_keys) ->> 'allow_portal_accounts_read')::boolean, false) AS allow_portal_accounts_read, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_portal_password_verify')::boolean, false) AS allow_portal_password_verify, "
  + "CASE WHEN jsonb_typeof(to_jsonb(data_api_keys) -> 'allowed_ips') = 'array' "
  + "THEN ARRAY(SELECT jsonb_array_elements_text(to_jsonb(data_api_keys) -> 'allowed_ips')) END AS allowed_ips";

/**
 * Права приёма увольнений (миграция 372), ведомостей (379), реестров ФСС (411), удержаний 1С (413) и чтения остатка (390) — через to_jsonb: без колонки
 * (бэкенд выкачен раньше миграции) поле false, а не ошибка SELECT — иначе проверка любого ключа data-API падала бы в
 * 401 и вставал бы обмен табелями.
 */
const DISMISSAL_IMPORT_COL =
  "COALESCE((to_jsonb(data_api_keys) ->> 'allow_payroll_dismissal_import')::boolean, false) AS allow_payroll_dismissal_import, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_payroll_payouts_import')::boolean, false) AS allow_payroll_payouts_import, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_payroll_fss_import')::boolean, false) AS allow_payroll_fss_import, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_payroll_deductions_import')::boolean, false) AS allow_payroll_deductions_import, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_payroll_remainder_read')::boolean, false) AS allow_payroll_remainder_read, "
  + "COALESCE((to_jsonb(data_api_keys) ->> 'allow_dismissal_timesheets')::boolean, false) AS allow_dismissal_timesheets, "
  + PORTAL_COLS;

const KEY_PUBLIC_COLS =
  'id, name, description, key_prefix, rate_limit_per_minute, allow_timesheet_ack, ' + DISMISSAL_IMPORT_COL + ', created_by, created_at, expires_at, revoked_at, last_used_at';

export const dataApiKeyService = {
  /** client — запись в транзакции вызывающего (вместе с аудитом, data-api-key-changes.service.ts). */
  async createKey(input: CreateKeyInput, client?: PoolClient): Promise<CreateKeyResult> {
    const { plaintext_token, prefix, secret } = generateRawToken();
    let row: { id: string } | null;
    try {
      const sql = `INSERT INTO data_api_keys
           (name, description, key_prefix, key_hash, rate_limit_per_minute, allow_timesheet_ack, expires_at, created_by,
            allow_payroll_dismissal_import, allow_payroll_payouts_import, allow_payroll_remainder_read,
            allow_portal_accounts_read, allowed_ips, allow_payroll_fss_import, allow_portal_password_verify,
            allow_payroll_deductions_import)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, $15, $16)
         RETURNING id`;
      const params = [
          input.name,
          input.description ?? null,
          prefix,
          hashSecret(secret),
          input.rate_limit_per_minute ?? 60,
          input.allow_timesheet_ack ?? false,
          input.expires_at ?? null,
          input.created_by,
          input.allow_payroll_dismissal_import ?? false,
          input.allow_payroll_payouts_import ?? false,
          input.allow_payroll_remainder_read ?? false,
          input.allow_portal_accounts_read ?? false,
          input.allowed_ips ?? null,
          input.allow_payroll_fss_import ?? false,
          input.allow_portal_password_verify ?? false,
          input.allow_payroll_deductions_import ?? false,
        ];
      row = client
        ? ((await client.query<{ id: string }>(sql, params)).rows[0] ?? null)
        : await queryOne<{ id: string }>(sql, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to create API key: ${msg}`);
    }

    if (!row) {
      throw new Error('Failed to create API key: unknown');
    }

    return { id: row.id, plaintext_token, prefix };
  },

  async listKeys(): Promise<Array<Omit<DataApiKeyRow, 'key_hash'>>> {
    try {
      return await query<Omit<DataApiKeyRow, 'key_hash'>>(
        `SELECT ${KEY_PUBLIC_COLS}
           FROM data_api_keys
          ORDER BY created_at DESC`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to list API keys: ${msg}`);
    }
  },

  async getKey(id: string): Promise<Omit<DataApiKeyRow, 'key_hash'> | null> {
    try {
      return await queryOne<Omit<DataApiKeyRow, 'key_hash'>>(
        `SELECT ${KEY_PUBLIC_COLS}
           FROM data_api_keys
          WHERE id = $1`,
        [id],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to load API key: ${msg}`);
    }
  },

  /** Ключ под блокировкой строки — в транзакции изменения: проверка прав и запись видят одно состояние. */
  async lockKey(client: PoolClient, id: string): Promise<Omit<DataApiKeyRow, 'key_hash'> | null> {
    const res = await client.query<Omit<DataApiKeyRow, 'key_hash'>>(
      `SELECT ${KEY_PUBLIC_COLS}
         FROM data_api_keys
        WHERE id = $1
        FOR UPDATE`,
      [id],
    );
    return res.rows[0] ?? null;
  },

  /**
   * Аутентификация публичного data-api токена (fot_<prefix>_<secret>) — зеркало
   * fot-data-api/app/services/auth.py: lookup по key_prefix, sha256(secret) сверяется
   * в постоянном времени, проверка revoked/expires, best-effort last_used_at.
   * Возвращает дискриминированный результат, чтобы middleware отдал 401 с причиной.
   */
  async authenticateRawToken(rawToken: string): Promise<
    | { ok: true; key: {
      id: string; name: string; rate_limit_per_minute: number; allow_timesheet_ack: boolean; allow_payroll_dismissal_import: boolean;
      allow_payroll_payouts_import: boolean; allow_payroll_fss_import: boolean; allow_payroll_deductions_import: boolean;
      allow_payroll_remainder_read: boolean; allow_dismissal_timesheets: boolean;
      allow_portal_accounts_read: boolean; allow_portal_password_verify: boolean; allowed_ips: string[] | null;
    } }
    | { ok: false; detail: string }
  > {
    const parsed = parseToken(rawToken);
    if (!parsed) return { ok: false, detail: 'Invalid token format' };

    let row: {
      id: string; name: string; key_hash: string;
      rate_limit_per_minute: number; allow_timesheet_ack: boolean; allow_payroll_dismissal_import?: boolean;
      allow_payroll_payouts_import?: boolean; allow_payroll_fss_import?: boolean; allow_payroll_deductions_import?: boolean;
      allow_payroll_remainder_read?: boolean; allow_dismissal_timesheets?: boolean;
      allow_portal_accounts_read?: boolean; allow_portal_password_verify?: boolean; allowed_ips?: string[] | null;
      expires_at: string | null; revoked_at: string | null;
    } | null;
    try {
      row = await queryOne(
        `SELECT id, name, key_hash, rate_limit_per_minute, allow_timesheet_ack, ${DISMISSAL_IMPORT_COL}, expires_at, revoked_at
           FROM data_api_keys
          WHERE key_prefix = $1
          LIMIT 1`,
        [parsed.prefix],
      );
    } catch {
      return { ok: false, detail: 'Invalid token' };
    }
    if (!row) return { ok: false, detail: 'Invalid token' };

    const expected = Buffer.from(row.key_hash ?? '', 'utf8');
    const actual = Buffer.from(hashSecret(parsed.secret), 'utf8');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      return { ok: false, detail: 'Invalid token' };
    }
    if (row.revoked_at) return { ok: false, detail: 'Token revoked' };
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      return { ok: false, detail: 'Token expired' };
    }

    // best-effort, ошибки игнорируем (как в Python-сервисе)
    void execute('UPDATE data_api_keys SET last_used_at = now() WHERE id = $1', [row.id])
      .catch(() => { /* noop */ });

    return {
      ok: true,
      key: {
        id: row.id,
        name: row.name,
        rate_limit_per_minute: row.rate_limit_per_minute,
        allow_timesheet_ack: row.allow_timesheet_ack === true,
        allow_payroll_dismissal_import: row.allow_payroll_dismissal_import === true,
        allow_payroll_payouts_import: row.allow_payroll_payouts_import === true,
        allow_payroll_fss_import: row.allow_payroll_fss_import === true,
        allow_payroll_deductions_import: row.allow_payroll_deductions_import === true,
        allow_payroll_remainder_read: row.allow_payroll_remainder_read === true,
        allow_dismissal_timesheets: row.allow_dismissal_timesheets === true,
        allow_portal_accounts_read: row.allow_portal_accounts_read === true,
        allow_portal_password_verify: row.allow_portal_password_verify === true,
        allowed_ips: Array.isArray(row.allowed_ips) ? row.allowed_ips : null,
      },
    };
  },

  async updateKey(
    id: string,
    patch: Partial<Pick<DataApiKeyRow,
      'name' | 'description' | 'rate_limit_per_minute' | 'allow_timesheet_ack' | 'allow_payroll_dismissal_import' | 'allow_payroll_payouts_import'
      | 'allow_payroll_fss_import' | 'allow_payroll_deductions_import' | 'allow_payroll_remainder_read' | 'allow_portal_accounts_read' | 'allow_portal_password_verify'
      | 'allow_dismissal_timesheets'
      | 'allowed_ips' | 'expires_at'>>,
    client?: PoolClient,
  ): Promise<void> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    const addParam = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };

    if (patch.name !== undefined) setClauses.push(`name = ${addParam(patch.name)}`);
    if (patch.description !== undefined) setClauses.push(`description = ${addParam(patch.description)}`);
    if (patch.rate_limit_per_minute !== undefined)
      setClauses.push(`rate_limit_per_minute = ${addParam(patch.rate_limit_per_minute)}`);
    if (patch.allow_timesheet_ack !== undefined)
      setClauses.push(`allow_timesheet_ack = ${addParam(patch.allow_timesheet_ack)}`);
    if (patch.allow_payroll_dismissal_import !== undefined)
      setClauses.push(`allow_payroll_dismissal_import = ${addParam(patch.allow_payroll_dismissal_import)}`);
    if (patch.allow_payroll_payouts_import !== undefined)
      setClauses.push(`allow_payroll_payouts_import = ${addParam(patch.allow_payroll_payouts_import)}`);
    if (patch.allow_payroll_fss_import !== undefined)
      setClauses.push(`allow_payroll_fss_import = ${addParam(patch.allow_payroll_fss_import)}`);
    if (patch.allow_payroll_deductions_import !== undefined)
      setClauses.push(`allow_payroll_deductions_import = ${addParam(patch.allow_payroll_deductions_import)}`);
    if (patch.allow_payroll_remainder_read !== undefined)
      setClauses.push(`allow_payroll_remainder_read = ${addParam(patch.allow_payroll_remainder_read)}`);
    if (patch.allow_dismissal_timesheets !== undefined)
      setClauses.push(`allow_dismissal_timesheets = ${addParam(patch.allow_dismissal_timesheets)}`);
    if (patch.allow_portal_accounts_read !== undefined)
      setClauses.push(`allow_portal_accounts_read = ${addParam(patch.allow_portal_accounts_read)}`);
    if (patch.allow_portal_password_verify !== undefined)
      setClauses.push(`allow_portal_password_verify = ${addParam(patch.allow_portal_password_verify)}`);
    if (patch.allowed_ips !== undefined) setClauses.push(`allowed_ips = ${addParam(patch.allowed_ips)}::text[]`);
    if (patch.expires_at !== undefined) setClauses.push(`expires_at = ${addParam(patch.expires_at)}`);

    if (setClauses.length === 0) return;

    const idPlaceholder = addParam(id);
    const sql = `UPDATE data_api_keys SET ${setClauses.join(', ')} WHERE id = ${idPlaceholder}`;
    try {
      if (client) await client.query(sql, params);
      else await execute(sql, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to update API key: ${msg}`);
    }
  },

  async revokeKey(id: string, client?: PoolClient): Promise<void> {
    const sql = `UPDATE data_api_keys SET revoked_at = now()
          WHERE id = $1 AND revoked_at IS NULL`;
    try {
      if (client) await client.query(sql, [id]);
      else await execute(sql, [id]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to revoke API key: ${msg}`);
    }
  },

  /**
   * Безвозвратное удаление ключа вместе с его логами и доступами.
   * Разрешено только для отозванных/истёкших ключей — гейт в контроллере.
   * data_api_key_tables уходит каскадом по FK, логи удаляем явно (FK там SET NULL).
   */
  async deleteKey(id: string, client?: PoolClient): Promise<void> {
    const run = async (c: PoolClient): Promise<void> => {
      await c.query('DELETE FROM data_api_request_logs WHERE key_id = $1', [id]);
      await c.query('DELETE FROM data_api_keys WHERE id = $1', [id]);
    };
    try {
      if (client) await run(client);
      else await withTransaction(run);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to delete API key: ${msg}`);
    }
  },

  async getKeyTables(keyId: string): Promise<Array<{ table_name: string; allowed_fields: string[] }>> {
    try {
      return await query<{ table_name: string; allowed_fields: string[] }>(
        `SELECT table_name, allowed_fields
           FROM data_api_key_tables
          WHERE key_id = $1
          ORDER BY table_name ASC`,
        [keyId],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to load key tables: ${msg}`);
    }
  },

  // Полная замена whitelist для ключа: удаляем всё и вставляем заново в одной
  // транзакции (UNIQUE(key_id, table_name) и нет нативного upsert по композитному ключу).
  async replaceKeyTables(
    keyId: string,
    entries: Array<{ table_name: string; allowed_fields: string[] }>,
    outerClient?: PoolClient,
  ): Promise<void> {
    const run = async (client: PoolClient): Promise<void> => {
      await client.query('DELETE FROM data_api_key_tables WHERE key_id = $1', [keyId]);
      // Построчная вставка: node-pg корректно сериализует JS string[] в text[].
      // unnest($::text[][]) тут не подходит — он разворачивает 2-D массив в
      // скаляры (а не по под-массиву на строку) и требует прямоугольный массив.
      // Кол-во записей ограничено zod-схемой (max 200), цикл безопасен.
      for (const entry of entries) {
        await client.query(
          `INSERT INTO data_api_key_tables (key_id, table_name, allowed_fields)
           VALUES ($1, $2, $3::text[])`,
          [keyId, entry.table_name, entry.allowed_fields],
        );
      }
    };
    try {
      if (outerClient) await run(outerClient);
      else await withTransaction(run);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to replace key tables: ${msg}`);
    }
  },

  /**
   * Best-effort запись строки лога — зеркало fot-data-api/app/services/logging.py.
   * Ошибки глотаем: логирование не должно ломать основной запрос.
   */
  async writeRequestLog(input: {
    key_id: string | null;
    table_name: string | null;
    ip: string | null;
    status_code: number;
    latency_ms: number | null;
    query_params: unknown;
    error_message?: string | null;
  }): Promise<void> {
    try {
      await execute(
        `INSERT INTO data_api_request_logs
           (key_id, table_name, ip, status_code, latency_ms, query_params, error_message)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          input.key_id,
          input.table_name,
          input.ip,
          input.status_code,
          input.latency_ms,
          input.query_params === null || input.query_params === undefined
            ? null
            : JSON.stringify(input.query_params),
          input.error_message ?? null,
        ],
      );
    } catch (err) {
      console.error('Data API writeRequestLog error:', err);
    }
  },

  async getRequestLogs(keyId: string, limit = 100): Promise<Array<{
    id: number; key_id: string | null; table_name: string | null; ip: string | null;
    status_code: number; latency_ms: number | null; query_params: unknown;
    error_message: string | null; created_at: string;
  }>> {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    try {
      return await query<{
        id: number; key_id: string | null; table_name: string | null; ip: string | null;
        status_code: number; latency_ms: number | null; query_params: unknown;
        error_message: string | null; created_at: string;
      }>(
        `SELECT id, key_id, table_name, ip, status_code, latency_ms, query_params, error_message, created_at
           FROM data_api_request_logs
          WHERE key_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [keyId, safeLimit],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'unknown';
      throw new Error(`Failed to load request logs: ${msg}`);
    }
  },
};
