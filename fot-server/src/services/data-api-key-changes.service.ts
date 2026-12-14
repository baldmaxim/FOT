/**
 * Изменения ключей data-API из «API-доступа» — каждое одной транзакцией вместе с записью аудита: не записался аудит —
 * откатывается и изменение (миграция 410, ревью 11.12). Состояние ключа читается под блокировкой строки, поэтому проверка
 * полномочий и запись видят одно и то же: два одновременных сохранения не обойдут проверку права на учётки портала.
 *
 * Ключ с правами на учётки портала — чтение учёток (410) или проверка пароля (412), сейчас или после изменения — меняет
 * только админ «вся организация» с кодом 2FA (data-api-portal-authority.service.ts); права сохраняются только вместе с
 * разрешёнными IP. Отзыв — любому редактору. Удалить такой ключ нельзя (только отозвать): удаление стёрло бы журнал
 * его запросов.
 */
import type { PoolClient } from 'pg';
import type { Request } from 'express';
import { withTransaction } from '../config/postgres.js';
import { hasAllowedIps } from '../utils/ip-allowlist.js';
import { auditService } from './audit.service.js';
import { dataApiKeyService, type CreateKeyInput, type CreateKeyResult } from './data-api-key.service.js';
import {
  assertPortalKeyAuthority,
  DataApiKeyChangeError,
  TWO_FACTOR_INVALID,
  type IPortalKeyActor,
} from './data-api-portal-authority.service.js';

export const PORTAL_KEY_IPS_REQUIRED = 'PORTAL_KEY_IPS_REQUIRED';
export const PORTAL_KEY_PURGE_FORBIDDEN = 'PORTAL_KEY_PURGE_FORBIDDEN';

interface IPortalRights {
  allow_portal_accounts_read?: boolean;
  allow_portal_password_verify?: boolean;
}

/** Есть ли у ключа (или у ключа после изменения) хоть одно право на учётки портала. */
const hasPortalRights = (rights: IPortalRights): boolean =>
  rights.allow_portal_accounts_read === true || rights.allow_portal_password_verify === true;

export interface IKeyChangeContext {
  req: Request;
  actor: IPortalKeyActor;
  /** Код 2FA из тела запроса; нужен только для ключа с учётками портала. */
  totpCode?: string | null;
}

export type DataApiKeyPatch = Parameters<typeof dataApiKeyService.updateKey>[1];

const notFound = (): DataApiKeyChangeError => new DataApiKeyChangeError(404, 'NOT_FOUND', 'API key not found');

function assertPortalIps(allowPortal: boolean, ips: readonly string[] | null | undefined): void {
  if (allowPortal && !hasAllowedIps(ips)) {
    throw new DataApiKeyChangeError(
      400,
      PORTAL_KEY_IPS_REQUIRED,
      'Ключу с правами на учётки портала нужен хотя бы один разрешённый IP',
    );
  }
}

/** Проверка полномочий; неверный код 2FA — в аудит отдельным соединением (транзакция изменения откатится). */
async function guardPortalKey(ctx: IKeyChangeContext): Promise<void> {
  try {
    await assertPortalKeyAuthority(ctx.actor, ctx.totpCode);
  } catch (err) {
    if (err instanceof DataApiKeyChangeError && err.code === TWO_FACTOR_INVALID) {
      await auditService.logFromRequest(ctx.req, ctx.actor.userId, '2FA_FAILED', {
        entityType: 'data_api_key',
        details: { context: 'data_api_portal_key' },
      });
    }
    throw err;
  }
}

const hasPatchChanges = (patch: DataApiKeyPatch): boolean => Object.values(patch).some(v => v !== undefined);

/** Были ли у ключа успешные запросы к учёткам портала (путь в журнале — относительно /api/public/v1, регистр любой). */
async function hasPortalRequestHistory(client: PoolClient, id: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1
       FROM data_api_request_logs
      WHERE key_id = $1
        AND lower(table_name) LIKE 'portal-accounts%'
        AND status_code < 400
      LIMIT 1`,
    [id],
  );
  return rows.length > 0;
}

export const dataApiKeyChangesService = {
  async createKey(ctx: IKeyChangeContext, input: Omit<CreateKeyInput, 'created_by'>): Promise<CreateKeyResult> {
    const allowPortal = hasPortalRights(input);
    assertPortalIps(allowPortal, input.allowed_ips);
    if (allowPortal) await guardPortalKey(ctx);
    return withTransaction(async client => {
      const result = await dataApiKeyService.createKey({ ...input, created_by: ctx.actor.userId }, client);
      await auditService.logFromRequestWithClient(client, ctx.req, ctx.actor.userId, 'DATA_API_KEY_CREATED', {
        entityType: 'data_api_key',
        entityId: result.id,
        details: {
          name: input.name,
          prefix: result.prefix,
          allow_portal_accounts_read: input.allow_portal_accounts_read === true,
          allow_portal_password_verify: input.allow_portal_password_verify === true,
          allowed_ips: input.allowed_ips ?? null,
        },
      });
      return result;
    });
  },

  /** Пустой патч — ни записи, ни аудита. */
  async updateKey(ctx: IKeyChangeContext, id: string, patch: DataApiKeyPatch): Promise<void> {
    await withTransaction(async client => {
      const existing = await dataApiKeyService.lockKey(client, id);
      if (!existing) throw notFound();
      if (!hasPatchChanges(patch)) return;

      const finalAllowPortal = hasPortalRights({
        allow_portal_accounts_read: patch.allow_portal_accounts_read ?? existing.allow_portal_accounts_read,
        allow_portal_password_verify: patch.allow_portal_password_verify ?? existing.allow_portal_password_verify,
      });
      const finalIps = patch.allowed_ips !== undefined ? patch.allowed_ips : existing.allowed_ips;
      if (hasPortalRights(existing) || finalAllowPortal) await guardPortalKey(ctx);
      assertPortalIps(finalAllowPortal, finalIps);

      await dataApiKeyService.updateKey(id, patch, client);
      await auditService.logFromRequestWithClient(client, ctx.req, ctx.actor.userId, 'DATA_API_KEY_UPDATED', {
        entityType: 'data_api_key',
        entityId: id,
        details: { ...patch },
      });
    });
  },

  /** Отзыв — любому редактору, без 2FA. true — отозван сейчас, false — уже был отозван. */
  async revokeKey(ctx: IKeyChangeContext, id: string): Promise<boolean> {
    return withTransaction(async client => {
      const existing = await dataApiKeyService.lockKey(client, id);
      if (!existing) throw notFound();
      if (existing.revoked_at) return false;
      await dataApiKeyService.revokeKey(id, client);
      await auditService.logFromRequestWithClient(client, ctx.req, ctx.actor.userId, 'DATA_API_KEY_REVOKED', {
        entityType: 'data_api_key',
        entityId: id,
      });
      return true;
    });
  },

  /**
   * Безвозвратное удаление — только отозванного или истёкшего ключа: действующий сначала отзывают, иначе одним кликом
   * обрывается боевая интеграция. Журнал запросов ключа удаляется вместе с ним; след в audit_logs остаётся.
   * Ключ с правами на учётки портала — сейчас или по истории успешных запросов к ним — не удаляется: его журнал запросов
   * должен остаться (право могли снять перед удалением).
   */
  async purgeKey(ctx: IKeyChangeContext, id: string): Promise<void> {
    await withTransaction(async client => {
      const existing = await dataApiKeyService.lockKey(client, id);
      if (!existing) throw notFound();
      const isExpired = !!existing.expires_at && new Date(existing.expires_at).getTime() <= Date.now();
      if (!existing.revoked_at && !isExpired) {
        throw new DataApiKeyChangeError(
          400,
          'KEY_ACTIVE',
          'Удалить можно только отозванный или истёкший ключ — сначала отзовите его',
        );
      }
      if (hasPortalRights(existing) || (await hasPortalRequestHistory(client, id))) {
        throw new DataApiKeyChangeError(
          409,
          PORTAL_KEY_PURGE_FORBIDDEN,
          'Ключ с правами на учётки портала удалить нельзя — только отозвать: журнал его запросов должен сохраниться',
        );
      }
      await dataApiKeyService.deleteKey(id, client);
      await auditService.logFromRequestWithClient(client, ctx.req, ctx.actor.userId, 'DATA_API_KEY_DELETED', {
        entityType: 'data_api_key',
        entityId: id,
        details: { name: existing.name, key_prefix: existing.key_prefix },
      });
    });
  },

  /** Таблицы уже проверены по схеме в контроллере. */
  async replaceKeyTables(
    ctx: IKeyChangeContext,
    id: string,
    tables: Array<{ table_name: string; allowed_fields: string[] }>,
  ): Promise<void> {
    await withTransaction(async client => {
      const existing = await dataApiKeyService.lockKey(client, id);
      if (!existing) throw notFound();
      if (hasPortalRights(existing)) await guardPortalKey(ctx);
      await dataApiKeyService.replaceKeyTables(id, tables, client);
      await auditService.logFromRequestWithClient(client, ctx.req, ctx.actor.userId, 'DATA_API_KEY_TABLES_UPDATED', {
        entityType: 'data_api_key',
        entityId: id,
        details: { tables_count: tables.length },
      });
    });
  },
};
