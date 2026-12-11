-- Откат 410: право ключа «Учётки портала» и разрешённые IP. Сначала откатить бэкенд и data-api (иначе создание ключа
-- упадёт на колонке), затем этот файл. Данные не теряются: право и адреса — только настройки ключа. Удалённые миграцией
-- выдачи служебных таблиц не восстанавливаются (на проде их не было).

BEGIN;

ALTER TABLE data_api_keys DROP COLUMN IF EXISTS allow_portal_accounts_read;
ALTER TABLE data_api_keys DROP COLUMN IF EXISTS allowed_ips;

COMMIT;
