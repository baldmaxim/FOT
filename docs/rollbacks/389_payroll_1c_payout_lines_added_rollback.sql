-- Откат 389: сотрудник, добавленный в ведомость в «Ведомостях 1С».
--
-- Порядок: сначала вернуть бэкенд на версию до 389, затем этот файл. Если добавленные строки уже есть, откат
-- останавливается: их пришлось бы удалить, а с ними и суммы в «Выплатах на карту».

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM payroll_1c_payout_lines WHERE resolution = 'added') THEN
    RAISE EXCEPTION 'В ведомостях есть добавленные в ФОТ сотрудники (%) — откат остановлен',
      (SELECT count(*) FROM payroll_1c_payout_lines WHERE resolution = 'added');
  END IF;
END $$;

ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_added_no_1c;
ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_amount_check;
ALTER TABLE payroll_1c_payout_lines ADD CONSTRAINT payroll_1c_payout_lines_amount_check CHECK (amount > 0);
ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_resolution_check;
ALTER TABLE payroll_1c_payout_lines ADD CONSTRAINT payroll_1c_payout_lines_resolution_check
  CHECK (resolution IN ('auto_id_fot', 'auto_id_all', 'confirmed', 'unmatched'));
COMMENT ON COLUMN payroll_1c_payout_lines.resolution IS
  'auto_id_all — по коду физлица 1С; confirmed — подтвердил оператор; unmatched — без сотрудника.';

ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_warnings_check;
ALTER TABLE payroll_1c_payout_imports DROP COLUMN IF EXISTS warnings;

COMMIT;
