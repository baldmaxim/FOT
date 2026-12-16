import { Response } from 'express';
import { z } from 'zod';
import { dataApiKeyService } from '../services/data-api-key.service.js';
import { dataApiKeyChangesService, type IKeyChangeContext } from '../services/data-api-key-changes.service.js';
import { DataApiKeyChangeError } from '../services/data-api-portal-authority.service.js';
import { dataApiSchemaService } from '../services/data-api-schema.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { AllowedIpsError, MAX_ALLOWED_IPS, sanitizeAllowedIps } from '../utils/ip-allowlist.js';

// Разрешённые IP (миграция 410): точные адреса; проверка и приведение — sanitizeAllowedIps, пустой список → null.
const allowedIpsSchema = z.array(z.string().max(64)).max(MAX_ALLOWED_IPS * 2).nullable().optional();
// Код 2FA — только для ключа с доступом к учёткам портала (data-api-portal-authority.service.ts).
const totpCodeSchema = z.string().trim().max(12).optional();

const createKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional().nullable(),
  rate_limit_per_minute: z.number().int().min(1).max(10000).optional(),
  // Единственный write-метод публичного API — по умолчанию закрыт.
  allow_timesheet_ack: z.boolean().optional(),
  // Приём увольнений из 1С — пишет «Оплачено», по умолчанию закрыт.
  allow_payroll_dismissal_import: z.boolean().optional(),
  // Приём ведомостей выплаты из 1С — пишет «Выплаты на карту (1С)», по умолчанию закрыт.
  allow_payroll_payouts_import: z.boolean().optional(),
  // Приём реестров прямых выплат ФСС из 1С — справочник «Реестры ФСС», по умолчанию закрыт.
  allow_payroll_fss_import: z.boolean().optional(),
  // Приём удержаний из 1С (займ, исп. документ, третье лицо, банк. издержки) — вычет из «Остатка», по умолчанию закрыт.
  allow_payroll_deductions_import: z.boolean().optional(),
  // Чтение «Остатка к выплате» — 1С по нему платит премии, по умолчанию закрыт.
  allow_payroll_remainder_read: z.boolean().optional(),
  // Учётки портала для auth (миграция 410): только с allowed_ips, ставит админ «вся организация» с кодом 2FA.
  allow_portal_accounts_read: z.boolean().optional(),
  // Проверка пароля для единого входа (миграция 412): те же условия, что у учёток.
  allow_portal_password_verify: z.boolean().optional(),
  allowed_ips: allowedIpsSchema,
  expires_at: z.string().datetime().optional().nullable(),
  totp_code: totpCodeSchema,
});

const updateKeySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  rate_limit_per_minute: z.number().int().min(1).max(10000).optional(),
  allow_timesheet_ack: z.boolean().optional(),
  allow_payroll_dismissal_import: z.boolean().optional(),
  allow_payroll_payouts_import: z.boolean().optional(),
  allow_payroll_fss_import: z.boolean().optional(),
  allow_payroll_deductions_import: z.boolean().optional(),
  allow_payroll_remainder_read: z.boolean().optional(),
  // Табели уволенных (миграция 415) — только правкой ключа: включают после прогона в тестовой базе 1С.
  allow_dismissal_timesheets: z.boolean().optional(),
  allow_portal_accounts_read: z.boolean().optional(),
  allow_portal_password_verify: z.boolean().optional(),
  allowed_ips: allowedIpsSchema,
  expires_at: z.string().datetime().nullable().optional(),
  totp_code: totpCodeSchema,
});

const updateTablesSchema = z.object({
  tables: z.array(z.object({
    table_name: z.string().min(1),
    allowed_fields: z.array(z.string().min(1)).min(1),
  })).max(200),
  totp_code: totpCodeSchema,
});

const purgeKeySchema = z.object({ totp_code: totpCodeSchema }).passthrough();

function handleZodError(error: unknown, res: Response): boolean {
  if (error instanceof z.ZodError) {
    res.status(400).json({ success: false, error: error.errors[0]?.message ?? 'Validation failed' });
    return true;
  }
  return false;
}

/** Ошибки изменения ключа (права, 2FA, IP, не найден) — ответ со статусом и кодом. */
function handleChangeError(error: unknown, res: Response): boolean {
  if (error instanceof DataApiKeyChangeError) {
    res.status(error.status).json({ success: false, error: error.message, code: error.code });
    return true;
  }
  if (error instanceof AllowedIpsError) {
    res.status(400).json({ success: false, error: error.message, code: 'INVALID_ALLOWED_IPS' });
    return true;
  }
  return false;
}

const changeContext = (req: AuthenticatedRequest, totpCode: string | undefined): IKeyChangeContext => ({
  req,
  actor: { userId: req.user.id, isAdmin: req.user.is_admin === true, roleCode: req.user.role_code },
  totpCode: totpCode ?? null,
});

export const adminDataApiController = {
  async listKeys(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const keys = await dataApiKeyService.listKeys();
      res.json({ success: true, data: keys });
    } catch (error) {
      console.error('Data API listKeys error:', error);
      res.status(500).json({ success: false, error: 'Failed to list API keys' });
    }
  },

  async createKey(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const payload = createKeySchema.parse(req.body);
      const result = await dataApiKeyChangesService.createKey(changeContext(req, payload.totp_code), {
        name: payload.name,
        description: payload.description ?? null,
        rate_limit_per_minute: payload.rate_limit_per_minute,
        allow_timesheet_ack: payload.allow_timesheet_ack,
        allow_payroll_dismissal_import: payload.allow_payroll_dismissal_import,
        allow_payroll_payouts_import: payload.allow_payroll_payouts_import,
        allow_payroll_fss_import: payload.allow_payroll_fss_import,
        allow_payroll_deductions_import: payload.allow_payroll_deductions_import,
        allow_payroll_remainder_read: payload.allow_payroll_remainder_read,
        allow_portal_accounts_read: payload.allow_portal_accounts_read,
        allow_portal_password_verify: payload.allow_portal_password_verify,
        allowed_ips: sanitizeAllowedIps(payload.allowed_ips),
        expires_at: payload.expires_at ?? null,
      });

      res.status(201).json({
        success: true,
        data: {
          id: result.id,
          prefix: result.prefix,
          // plaintext_token показывается ровно один раз — клиент обязан его сохранить.
          plaintext_token: result.plaintext_token,
        },
      });
    } catch (error) {
      if (handleZodError(error, res)) return;
      if (handleChangeError(error, res)) return;
      console.error('Data API createKey error:', error);
      res.status(500).json({ success: false, error: 'Failed to create API key' });
    }
  },

  async updateKey(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { totp_code: totpCode, allowed_ips: allowedIps, ...rest } = updateKeySchema.parse(req.body);
      await dataApiKeyChangesService.updateKey(changeContext(req, totpCode), id, {
        ...rest,
        ...(allowedIps !== undefined ? { allowed_ips: sanitizeAllowedIps(allowedIps) } : {}),
      });
      res.json({ success: true });
    } catch (error) {
      if (handleZodError(error, res)) return;
      if (handleChangeError(error, res)) return;
      console.error('Data API updateKey error:', error);
      res.status(500).json({ success: false, error: 'Failed to update API key' });
    }
  },

  async revokeKey(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const revoked = await dataApiKeyChangesService.revokeKey(changeContext(req, undefined), id);
      res.json(revoked ? { success: true } : { success: true, message: 'Already revoked' });
    } catch (error) {
      if (handleChangeError(error, res)) return;
      console.error('Data API revokeKey error:', error);
      res.status(500).json({ success: false, error: 'Failed to revoke API key' });
    }
  },

  /**
   * Безвозвратное удаление ключа вместе с логами и доступами.
   * Только для отозванных/истёкших: действующий ключ сначала нужно отозвать —
   * иначе одним кликом можно оборвать боевую интеграцию 1С.
   */
  async deleteKey(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { totp_code: totpCode } = purgeKeySchema.parse(req.body ?? {});
      await dataApiKeyChangesService.purgeKey(changeContext(req, totpCode), id);
      res.json({ success: true });
    } catch (error) {
      if (handleZodError(error, res)) return;
      if (handleChangeError(error, res)) return;
      console.error('Data API deleteKey error:', error);
      res.status(500).json({ success: false, error: 'Failed to delete API key' });
    }
  },

  async getKeyTables(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const existing = await dataApiKeyService.getKey(id);
      if (!existing) {
        res.status(404).json({ success: false, error: 'API key not found' });
        return;
      }
      const tables = await dataApiKeyService.getKeyTables(id);
      res.json({ success: true, data: tables });
    } catch (error) {
      console.error('Data API getKeyTables error:', error);
      res.status(500).json({ success: false, error: 'Failed to load key tables' });
    }
  },

  async updateKeyTables(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const payload = updateTablesSchema.parse(req.body);

      // Дополнительная защита: даже если кто-то пошлёт запрос вручную мимо UI,
      // отсекаем чувствительные таблицы и поля.
      const schema = await dataApiSchemaService.getFullSchema();
      const allowedTablesIndex = new Map(schema.map(t => [t.name, new Set(t.columns.map(c => c.name))]));

      for (const entry of payload.tables) {
        const allowedFields = allowedTablesIndex.get(entry.table_name);
        if (!allowedFields) {
          res.status(400).json({ success: false, error: `Таблица ${entry.table_name} недоступна для публичного API` });
          return;
        }
        const invalid = entry.allowed_fields.find(field => !allowedFields.has(field));
        if (invalid) {
          res.status(400).json({ success: false, error: `Поле ${entry.table_name}.${invalid} недоступно` });
          return;
        }
      }

      await dataApiKeyChangesService.replaceKeyTables(changeContext(req, payload.totp_code), id, payload.tables);
      res.json({ success: true });
    } catch (error) {
      if (handleZodError(error, res)) return;
      if (handleChangeError(error, res)) return;
      console.error('Data API updateKeyTables error:', error);
      res.status(500).json({ success: false, error: 'Failed to update key tables' });
    }
  },

  async getKeyLogs(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const limit = Math.min(parseInt((req.query.limit as string) || '100', 10) || 100, 500);
      const existing = await dataApiKeyService.getKey(id);
      if (!existing) {
        res.status(404).json({ success: false, error: 'API key not found' });
        return;
      }
      const logs = await dataApiKeyService.getRequestLogs(id, limit);
      res.json({ success: true, data: logs });
    } catch (error) {
      console.error('Data API getKeyLogs error:', error);
      res.status(500).json({ success: false, error: 'Failed to load logs' });
    }
  },

  async getDbSchema(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const schema = await dataApiSchemaService.getFullSchema();
      res.json({ success: true, data: schema });
    } catch (error) {
      console.error('Data API getDbSchema error:', error);
      res.status(500).json({ success: false, error: 'Failed to load DB schema' });
    }
  },
};
