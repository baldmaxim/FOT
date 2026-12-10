-- Откат 403: комментарий и файлы удержаний.
--
-- ВНИМАНИЕ: комментарии и строки файлов удаляются безвозвратно (их след — в аудите). Объекты R2 этот скрипт не трогает —
-- они останутся без строк (сироты). Сначала откатить бэкенд на версию без 403 (он не читает колонки и таблицы), затем
-- этот скрипт. Повторный запуск безопасен.

BEGIN;

DROP TABLE IF EXISTS payroll_planned_deduction_files;
DROP TABLE IF EXISTS staff_deduction_files;

ALTER TABLE payroll_planned_deduction_changes
  DROP COLUMN IF EXISTS prev_comment,
  DROP COLUMN IF EXISTS comment;

ALTER TABLE payroll_planned_deductions DROP CONSTRAINT IF EXISTS payroll_planned_deductions_comment_ck;
ALTER TABLE payroll_planned_deductions DROP COLUMN IF EXISTS comment;

ALTER TABLE staff_deductions DROP CONSTRAINT IF EXISTS staff_deductions_comment_ck;
ALTER TABLE staff_deductions DROP COLUMN IF EXISTS comment;

COMMIT;
