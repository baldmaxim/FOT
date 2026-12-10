-- Откат 402: перед возвратом бэкенда на версию без deleted_at.
--
-- Прежний бэкенд не знает пометки и посчитал бы удалённые суммы — поэтому помеченные строки удаляются целиком (их
-- данные уже в аудите *_DELETED), затем колонки. Файлы удалённых разовых доплат уходят каскадом; объекты R2 остаются
-- (чистка сирот — отдельно). Сначала посмотреть, что уйдёт:
--   SELECT 'staff_deductions', count(*) FROM staff_deductions WHERE deleted_at IS NOT NULL
--   UNION ALL SELECT 'planned_deductions', count(*) FROM payroll_planned_deductions WHERE deleted_at IS NOT NULL
--   UNION ALL SELECT 'one_time_supplements', count(*) FROM payroll_one_time_supplements WHERE deleted_at IS NOT NULL;

BEGIN;

DELETE FROM staff_deductions WHERE deleted_at IS NOT NULL;
DELETE FROM payroll_planned_deductions WHERE deleted_at IS NOT NULL;
DELETE FROM payroll_one_time_supplements WHERE deleted_at IS NOT NULL;

DROP INDEX IF EXISTS staff_deductions_active_month;
DROP INDEX IF EXISTS payroll_planned_deductions_active_employee;
DROP INDEX IF EXISTS payroll_one_time_supplements_active_month;

ALTER TABLE staff_deductions
  DROP CONSTRAINT IF EXISTS staff_deductions_deleted_ck,
  DROP COLUMN IF EXISTS deleted_at, DROP COLUMN IF EXISTS deleted_by, DROP COLUMN IF EXISTS deleted_by_name;
ALTER TABLE payroll_planned_deductions
  DROP CONSTRAINT IF EXISTS payroll_planned_deductions_deleted_ck,
  DROP COLUMN IF EXISTS deleted_at, DROP COLUMN IF EXISTS deleted_by, DROP COLUMN IF EXISTS deleted_by_name;
ALTER TABLE payroll_one_time_supplements
  DROP CONSTRAINT IF EXISTS payroll_one_time_supplements_deleted_ck,
  DROP COLUMN IF EXISTS deleted_at, DROP COLUMN IF EXISTS deleted_by, DROP COLUMN IF EXISTS deleted_by_name;
ALTER TABLE payroll_planned_supplements DROP COLUMN IF EXISTS created_by_name;

COMMIT;
