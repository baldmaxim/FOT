-- 419: «Вернуть» удалённое плановое удержание — событие истории «возвращено» (решение пользователя 15.12.2026).
--
-- Зачем. С миграции 402 удалённые доплаты и удержания остаются в реестре зачёркнутыми. Теперь их можно вернуть (↺ на
-- месте ✎): разовая доплата, разовое и плановое удержание. Возврат снимает пометку (deleted_at/by/by_name → NULL) —
-- документ снова в расчёте ровно как до удаления. Новых колонок нет; у планового удержания возврат пишется в историю
-- карточки (payroll_planned_deduction_changes) событием 'restored' — его и пускает CHECK.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: новый бэкенд пишет 'restored'. Прежний бэкенд с широким CHECK работает как раньше.
-- Откат — docs/rollbacks/419_payroll_planned_deduction_restored_rollback.sql (только пока событий 'restored' нет).
-- Повторный запуск безопасен.

BEGIN;

ALTER TABLE payroll_planned_deduction_changes DROP CONSTRAINT IF EXISTS payroll_planned_deduction_change_action;
ALTER TABLE payroll_planned_deduction_changes ADD CONSTRAINT payroll_planned_deduction_change_action
  CHECK (action IN ('assigned', 'changed', 'closed', 'removed', 'restored'));

COMMENT ON TABLE payroll_planned_deduction_changes IS
  'История плановых удержаний для карточки: assigned / changed / closed (убрано с месяца) / removed / restored (возвращено удалённое, миграция 419), «было → стало» снимком. См. миграцию 357.';

COMMIT;
