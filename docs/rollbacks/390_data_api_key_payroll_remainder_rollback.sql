-- Откат 390: право ключа «Остаток к выплате». Сначала откатить бэкенд (иначе создание ключа упадёт на колонке),
-- затем этот файл. Данные не теряются: право — только флаг ключа.

BEGIN;

ALTER TABLE data_api_keys DROP COLUMN IF EXISTS allow_payroll_remainder_read;

COMMIT;
