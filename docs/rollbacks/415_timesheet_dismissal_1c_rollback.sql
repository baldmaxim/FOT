-- Откат 415: табели уволенных для 1С. Сначала откатить бэкенд (иначе портал и API упадут на таблицах), затем этот файл.
--
-- ВНИМАНИЕ: удаляются отправленные редакции и подтверждения 1С. Если 1С уже загружала табели уволенных, их дни в 1С
-- останутся без источника в ФОТ, а табели отделов после отката снова не берут уволенных в месяце (как до 415) —
-- перед откатом выгрузить список: SELECT u.employee_id, u.month, v.revision, v.date_from, v.date_to
--   FROM timesheet_dismissal_1c_units u JOIN timesheet_dismissal_1c_versions v ON v.unit_id = u.id ORDER BY 1, 2, 3;

BEGIN;

ALTER TABLE data_api_keys DROP COLUMN IF EXISTS allow_dismissal_timesheets;
DROP TABLE IF EXISTS timesheet_dismissal_1c_exports;
DROP TABLE IF EXISTS timesheet_dismissal_1c_versions;
DROP TABLE IF EXISTS timesheet_dismissal_1c_units;

COMMIT;
