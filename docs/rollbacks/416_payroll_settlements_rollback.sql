-- Откат 416: перерасчёты и сальдо взаиморасчётов.
--
-- СНАЧАЛА откатить бэкенд на версию без взаиморасчётов. Закреплённые редакции, регистр и решения удаляются безвозвратно:
-- перед откатом — выгрузка таблиц (pg_dump -t), если в них уже есть данные.

BEGIN;

DROP TABLE IF EXISTS payroll_recalc_checks;
DROP TABLE IF EXISTS payroll_settlement_positions;
DROP TABLE IF EXISTS payroll_settlement_movements;
DROP TABLE IF EXISTS payroll_calc_versions;
DROP TABLE IF EXISTS payroll_settlement_operations;
DROP TABLE IF EXISTS payroll_settlement_access;
DROP FUNCTION IF EXISTS payroll_settlement_immutable();

COMMIT;
