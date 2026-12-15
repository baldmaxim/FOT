-- Откат 419: прежний CHECK истории плановых удержаний (без 'restored').
--
-- Только пока возвратов не было: события 'restored' — история карточки, их не удаляем. Есть хоть одно — откат
-- останавливается; прежний бэкенд с широким CHECK из 419 работает и так, откатывать миграцию не нужно.
-- Проверка: SELECT count(*) FROM payroll_planned_deduction_changes WHERE action = 'restored';

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM payroll_planned_deduction_changes WHERE action = 'restored') THEN
    RAISE EXCEPTION 'Есть события restored — откат 419 не нужен: прежний бэкенд работает с широким CHECK';
  END IF;
END $$;

ALTER TABLE payroll_planned_deduction_changes DROP CONSTRAINT IF EXISTS payroll_planned_deduction_change_action;
ALTER TABLE payroll_planned_deduction_changes ADD CONSTRAINT payroll_planned_deduction_change_action
  CHECK (action IN ('assigned', 'changed', 'closed', 'removed'));

COMMENT ON TABLE payroll_planned_deduction_changes IS
  'История плановых удержаний для карточки: assigned / changed / closed (убрано с месяца) / removed, «было → стало» снимком. См. миграцию 357.';

COMMIT;
