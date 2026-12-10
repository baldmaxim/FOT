-- Откат 404: только пока документов «Питание на участок» нет.
--
-- Когда документы есть — не откатывать, а выключить (данные и защита строк остаются):
--   UPDATE payroll_deduction_kinds SET split_by_site_days = false;
-- Бэкенд ниже версии с 404 после появления документов не возвращать: его правка и удаление строк участка не защищены.
--
-- Первым шагом — стоп, если документ есть (даже удалённый: его строки остаются в реестре для истории).

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM staff_deduction_distributions) THEN
    RAISE EXCEPTION 'Откат 404 невозможен: есть документы «Питание на участок». Выключите признак вида вместо отката.';
  END IF;
END $$;

DROP INDEX IF EXISTS staff_deductions_distribution_employee_active;
DROP INDEX IF EXISTS staff_deductions_distribution;
ALTER TABLE staff_deductions
  DROP CONSTRAINT IF EXISTS staff_deductions_distribution_ck,
  DROP CONSTRAINT IF EXISTS staff_deductions_distribution_version_fk,
  DROP CONSTRAINT IF EXISTS staff_deductions_distribution_fk,
  DROP COLUMN IF EXISTS distribution_id,
  DROP COLUMN IF EXISTS distribution_revision,
  DROP COLUMN IF EXISTS worked_days,
  DROP COLUMN IF EXISTS brigade_days;

DROP TABLE IF EXISTS staff_deduction_distribution_versions;
DROP TABLE IF EXISTS staff_deduction_distributions;

DROP INDEX IF EXISTS payroll_deduction_kinds_split_by_site_days_one;
ALTER TABLE payroll_deduction_kinds DROP COLUMN IF EXISTS split_by_site_days;

COMMIT;
