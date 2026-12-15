-- 418: вид графика «По датам (как в 1С)» (план 15.12.2026, Потапов 2533, «Студенты 3/4ч»).
--
-- В 1С график студента — дни, расставленные по датам (13 дн. в месяц), а не повторяющийся цикл: цикл до 28 дней
-- его не повторит (в декабре 2026 1.12 рабочий, 29.12 выходной — в цикле это один слот). Новый pattern_type 'dates':
-- рабочий день = дата есть в date_days, часы — смены шаблона. Праздники производственного календаря к нему не
-- применяются: сетка 1С их уже учла. Месяц без единой даты — «график не заполнен», а не норма 0.
--
-- Формат date_days (JSONB-объект, ключ — дата YYYY-MM-DD рабочего дня):
--   {"2026-11-02": {}, "2026-11-03": {}, ...}
-- Значение — пустой объект: часы отдельного дня — позже (решение 15.12).
--
-- Для существующих графиков поведение не меняется: date_days = NULL.
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен.
-- Откат: docs/rollbacks/418_work_schedules_date_days_rollback.sql (только пока нет графиков 'dates').

BEGIN;

ALTER TABLE public.work_schedules
  ADD COLUMN IF NOT EXISTS date_days JSONB;

COMMENT ON COLUMN public.work_schedules.date_days IS
  'Только при pattern_type = ''dates'': рабочие дни по датам {"YYYY-MM-DD": {}}; дата вне объекта — выходной.';

ALTER TABLE public.work_schedules
  DROP CONSTRAINT IF EXISTS work_schedules_pattern_type_check;
ALTER TABLE public.work_schedules
  ADD CONSTRAINT work_schedules_pattern_type_check
  CHECK (pattern_type IN ('5+0','5+2','6+0','custom','cycle','dates'));

ALTER TABLE public.work_schedules
  DROP CONSTRAINT IF EXISTS work_schedules_dates_consistency_check;
ALTER TABLE public.work_schedules
  ADD CONSTRAINT work_schedules_dates_consistency_check
  CHECK (
    pattern_type <> 'dates'
    OR (date_days IS NOT NULL AND jsonb_typeof(date_days) = 'object')
  );

COMMIT;
