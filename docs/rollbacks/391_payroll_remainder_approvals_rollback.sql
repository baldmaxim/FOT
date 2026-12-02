-- Откат 391: отметки «К выплате» пропадут. До отката выкатить бэкенд без отметок — иначе метод для 1С отвечает 503.
BEGIN;
DROP TABLE IF EXISTS payroll_remainder_approvals;
COMMIT;
