-- Откат 405: операции окон «Удержание», «Плановое удержание», «Плановая доплата».
--
-- Документы, добавленные пакетом, остаются (это обычные строки сотрудников) — снимается только их связь с операцией.
-- СНАЧАЛА откатить бэкенд на версию без пакета (иначе он будет писать operation_id в несуществующую колонку).

BEGIN;

DROP INDEX IF EXISTS staff_deductions_operation_employee;
DROP INDEX IF EXISTS payroll_planned_deductions_operation_employee;
DROP INDEX IF EXISTS payroll_planned_supplements_operation_employee;

ALTER TABLE staff_deductions DROP COLUMN IF EXISTS operation_id;
ALTER TABLE payroll_planned_deductions DROP COLUMN IF EXISTS operation_id;
ALTER TABLE payroll_planned_supplements DROP COLUMN IF EXISTS operation_id;

DROP TABLE IF EXISTS payroll_document_operations;

COMMIT;
