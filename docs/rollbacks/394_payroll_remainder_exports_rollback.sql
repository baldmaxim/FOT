-- Откат 394: подтверждения 1С пропадут. До отката выкатить бэкенд без подтверждений — иначе метод для 1С отвечает 503.
BEGIN;
DROP TABLE IF EXISTS payroll_remainder_exports;
COMMIT;
