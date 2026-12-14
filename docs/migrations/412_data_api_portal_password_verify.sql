-- 412: единый вход (Keycloak) по паролю ФОТ, этап 2 — проверка пароля через ФОТ (решение 11.12.2026).
--
-- allow_portal_password_verify — право ключа проверять пароль учётки портала
-- (POST /api/public/v1/portal-accounts/verify-password). Ответ — только «пароль верен и вход разрешён» да/нет; хэш из
-- ФОТ не уходит. Как и учётки (410), сохраняется только с непустым allowed_ips, ставит и меняет у такого ключа только
-- админ с охватом «вся организация» и кодом 2FA; ключ с правами на учётки только отзывается, не удаляется.
--
-- По умолчанию закрыто у всех ключей. ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: бэкенд без миграции читает ключи (через to_jsonb,
-- права нет), но создать новый ключ не сможет — INSERT пишет колонку напрямую. Повторный запуск безопасен.
-- Откат — docs/rollbacks/412_data_api_portal_password_verify_rollback.sql.

BEGIN;

ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_portal_password_verify BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN data_api_keys.allow_portal_password_verify IS
  'Проверка пароля учётки портала для единого входа (POST /api/public/v1/portal-accounts/verify-password). Только с непустым allowed_ips. По умолчанию закрыто.';

COMMIT;
