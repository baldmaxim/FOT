-- 407: «Питание на участок» снова делится по всем дням бригад участка — объект расчёта (406) больше не хранится
-- (решение пользователя 10.12.2026: выбор «Объект» убран из окна).
--
-- Порядок: только после бэкенда без объекта на всех экземплярах. Бэкенд с 406 пишет object_id/object_name в каждую
-- версию — после 407 его сохранение упадёт. Документы и их строки не меняются, теряется только подпись объекта у версий.
--
-- Повторный запуск безопасен. Откат — docs/rollbacks/407_staff_deduction_distribution_drop_object_rollback.sql.

BEGIN;

ALTER TABLE staff_deduction_distribution_versions
  DROP CONSTRAINT IF EXISTS staff_deduction_distribution_versions_object_ck,
  DROP COLUMN IF EXISTS object_id,
  DROP COLUMN IF EXISTS object_name;

COMMIT;
