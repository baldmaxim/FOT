-- 389: «Ведомости 1С» — сотрудник, добавленный в ведомость в ФОТ.
--
-- Зачем (решение пользователя 02.12.2026). В окне ведомости «Добавить» → сотрудник ФОТ: строка с суммой 0,00 в конце
-- ведомости. Сумму ему вносят карандашом, у другого сотрудника её вычитают тоже карандашом (388: итог = Σ строк), так
-- итог остаётся прежним. Добавленного можно править и удалить.
--
--  - resolution = 'added' — строка добавлена в ФОТ, в 1С её нет. Сумма у неё может быть 0 (только что добавлена);
--    код физлица 1С, ID_FOT и бригада 1С — пусто. Сопоставление 1С учится на прошлых строках только по auto_id_fot,
--    auto_id_all и confirmed — добавленные строки в него не попадают.
--  - Новая версия ведомости из 1С по API: добавленные остаются (номера после строк 1С); сумма строки 1С, исправленная в
--    ФОТ, остаётся, если строка в 1С та же (line_key — ФИО и сумма 1С), иначе — сумма 1С и предупреждение.
--  - payroll_1c_payout_imports.warnings — предупреждения приёма из 1С; в окне ведомости — все после её последней правки.
--
-- ПРИМЕНЯТЬ ПОСЛЕ 388 И ДО ДЕПЛОЯ БЭКЕНДА; прежний бэкенд с ней работает. Повторный запуск безопасен.
-- Откат — docs/rollbacks/389_payroll_1c_payout_lines_added_rollback.sql.

BEGIN;

ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_resolution_check;
ALTER TABLE payroll_1c_payout_lines ADD CONSTRAINT payroll_1c_payout_lines_resolution_check
  CHECK (resolution IN ('auto_id_fot', 'auto_id_all', 'confirmed', 'unmatched', 'added'));

ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_amount_check;
ALTER TABLE payroll_1c_payout_lines ADD CONSTRAINT payroll_1c_payout_lines_amount_check
  CHECK (amount > 0 OR (resolution = 'added' AND amount >= 0));

ALTER TABLE payroll_1c_payout_lines DROP CONSTRAINT IF EXISTS payroll_1c_payout_lines_added_no_1c;
ALTER TABLE payroll_1c_payout_lines ADD CONSTRAINT payroll_1c_payout_lines_added_no_1c
  CHECK (resolution <> 'added' OR (person_id_all IS NULL AND id_fot_1c IS NULL AND brigade_1c IS NULL));

ALTER TABLE payroll_1c_payout_imports ADD COLUMN IF NOT EXISTS warnings TEXT[];
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_warnings_check;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_warnings_check
  CHECK (warnings IS NULL OR (cardinality(warnings) BETWEEN 1 AND 500));

COMMENT ON COLUMN payroll_1c_payout_lines.resolution IS
  'auto_id_fot / auto_id_all — найден по ID_FOT или коду физлица 1С; confirmed — выбран вручную; unmatched — без '
  'сотрудника; added — сотрудник добавлен в ведомость в «Ведомостях 1С» (389), в 1С этой строки нет.';
COMMENT ON COLUMN payroll_1c_payout_imports.warnings IS
  'Предупреждения приёма из 1С (389): сумма, исправленная в ФОТ, заменена суммой 1С и т. п. NULL — нет.';

COMMIT;
