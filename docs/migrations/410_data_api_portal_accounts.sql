-- 410: учётки портала для auth (Keycloak), этап 1 — без паролей и хэшей (решение 11.12.2026 после ревью).
--
-- allow_portal_accounts_read — право ключа читать список учёток портала (GET /api/public/v1/portal-accounts и /ids).
-- allowed_ips — точные адреса, с которых ключ принимается обоими API (/api/public/v1 и /external/v1); NULL — без
-- ограничения, как у всех ключей до миграции. Право на учётки сохраняется только вместе с непустым списком адресов.
-- Ставить и менять у ключа с этим правом может только админ с охватом «вся организация» и кодом 2FA.
--
-- По умолчанию закрыто у всех ключей. Бэкенд и data-api читают колонки через to_jsonb — выкаченные раньше миграции не
-- падают. ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: создание ключа пишет колонки напрямую. Повторный запуск безопасен.
-- Откат — docs/rollbacks/410_data_api_portal_accounts_rollback.sql.

BEGIN;

ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_portal_accounts_read BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allowed_ips TEXT[] NULL;

COMMENT ON COLUMN data_api_keys.allow_portal_accounts_read IS
  'Чтение учёток портала для auth (GET /api/public/v1/portal-accounts, /ids). Только с непустым allowed_ips. По умолчанию закрыто.';
COMMENT ON COLUMN data_api_keys.allowed_ips IS
  'Точные IP, с которых принимается ключ (оба API: /api/public/v1 и /external/v1). NULL — без ограничения.';

-- Служебные таблицы авторизации закрыты для выдачи (data-api-schema.service.ts, fot-data-api query.py). На проде 11.12
-- таких выдач 0 — удаление на случай ручной вставки.
DELETE FROM data_api_key_tables
 WHERE table_name IN ('user_profiles', 'telegram_link_tokens', 'system_settings');

COMMIT;
