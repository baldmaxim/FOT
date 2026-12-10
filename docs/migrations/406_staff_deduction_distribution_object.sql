-- 406: «Питание на участок» делится по дням на объекте (решение пользователя 10.12.2026).
--
-- Зачем. Сверка с файлами письма за ноябрь 2026: питание участка считают по строкам «Единого 1С» только одного объекта
-- (ЖК «Дом 56»), а не по всем дням бригад. Бригада работает на нескольких объектах: у участка Кенгашева по всем объектам
-- 1 336 дн., на «Дом 56» — 983. Теперь окно выбирает объект, дни человека — колонка «Дни» его строк «Единого 1С» по этому
-- объекту (режим skud — объект прохода, режим object — закреплённый объект).
--
-- Версия расчёта помнит объект: object_id — skud_objects.id на момент расчёта, object_name — его название (снимок, без
-- FK, как brigade_ids). Версии до 406 (документов на проде нет) — NULL, «все объекты». Новые версии бэкенд пишет только
-- с объектом.
--
-- Повторный запуск безопасен.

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

COMMENT ON COLUMN staff_deduction_distribution_versions.object_id IS
  'Объект расчёта (skud_objects.id): делится по дням «Единого 1С» только на нём. До 406 — NULL (все объекты).';
COMMENT ON COLUMN staff_deduction_distribution_versions.object_name IS
  'Название объекта на момент расчёта (skud_objects.name). См. 406.';

COMMIT;
