-- Откат 406: объект расчёта «Питания на участок» больше не хранится.
--
-- Бэкенд с 406 пишет объект в каждую версию: сначала вернуть бэкенд до 406, затем откатывать. Документы остаются, их
-- строки и суммы не меняются — теряется только подпись объекта у версий.

BEGIN;

ALTER TABLE staff_deduction_distribution_versions
  DROP CONSTRAINT IF EXISTS staff_deduction_distribution_versions_object_ck,
  DROP COLUMN IF EXISTS object_id,
  DROP COLUMN IF EXISTS object_name;

COMMIT;
