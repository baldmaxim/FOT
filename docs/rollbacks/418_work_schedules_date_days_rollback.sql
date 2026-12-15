-- Откат 418: вид графика «По датам». Только пока нет шаблонов pattern_type = 'dates' (иначе CHECK упадёт:
-- сначала перевести такие шаблоны в цикл в интерфейсе) и до отката бэкенда на версию без 'dates'.

BEGIN;

ALTER TABLE public.work_schedules
  DROP CONSTRAINT IF EXISTS work_schedules_dates_consistency_check;

ALTER TABLE public.work_schedules
  DROP CONSTRAINT IF EXISTS work_schedules_pattern_type_check;
ALTER TABLE public.work_schedules
  ADD CONSTRAINT work_schedules_pattern_type_check
  CHECK (pattern_type IN ('5+0','5+2','6+0','custom','cycle'));

ALTER TABLE public.work_schedules
  DROP COLUMN IF EXISTS date_days;

COMMIT;
