-- Откат 407: вернуть колонки объекта расчёта (как 406). Значения у версий не восстанавливаются — NULL, «все объекты».
-- Бэкенд без объекта колонки не читает и не пишет: откат его не ломает.

BEGIN;

ALTER TABLE staff_deduction_distribution_versions
  ADD COLUMN IF NOT EXISTS object_id uuid,
  ADD COLUMN IF NOT EXISTS object_name text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'staff_deduction_distribution_versions_object_ck'
  ) THEN
    ALTER TABLE staff_deduction_distribution_versions
      ADD CONSTRAINT staff_deduction_distribution_versions_object_ck
      CHECK ((object_id IS NULL) = (object_name IS NULL) AND (object_name IS NULL OR btrim(object_name) <> ''));
  END IF;
END $$;

COMMIT;
