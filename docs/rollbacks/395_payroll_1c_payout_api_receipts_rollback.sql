-- Откат 395: журнал приёма ведомостей 1С и отметка «снята в ФОТ» пропадут. До отката выкатить бэкенд без 395 —
-- иначе приём ведомостей из 1С падает (бэкенд пишет cancel_source).
BEGIN;
ALTER TABLE payroll_1c_payout_api_states DROP CONSTRAINT IF EXISTS payroll_1c_payout_api_states_cancel_source_check;
ALTER TABLE payroll_1c_payout_api_states DROP COLUMN IF EXISTS cancel_source;
DROP TABLE IF EXISTS payroll_1c_payout_api_receipts;
COMMIT;
