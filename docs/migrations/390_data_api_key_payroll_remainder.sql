-- 390: право ключа data-API читать «Остаток к выплате» (GET /api/public/v1/payroll/remainder) — решение пользователя
-- 02.12.2026: 1С по остатку формирует ведомость «Премии» и платит её.
--
-- По умолчанию закрыто у всех ключей, в том числе у api_1C: галочку «Остаток к выплате» в «API-доступ» включают
-- вручную, после сверки остатка с 1С до копейки. Бэкенд читает право через to_jsonb — выкаченный раньше миграции не
-- падает (право false). ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: создание ключа пишет колонку напрямую. Повторный запуск безопасен.
-- Откат — docs/rollbacks/390_data_api_key_payroll_remainder_rollback.sql.

BEGIN;

ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_payroll_remainder_read BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN data_api_keys.allow_payroll_remainder_read IS
  'Чтение «Остатка к выплате» (GET /api/public/v1/payroll/remainder): 1С по нему платит премии. По умолчанию закрыто.';

COMMIT;
