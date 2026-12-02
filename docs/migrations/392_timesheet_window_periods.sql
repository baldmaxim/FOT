-- 392: «Режим табелирования» — период назначения «с … по …» месяцами.
--
-- «Офис» отделу (timesheet_office_departments, 291) и личное назначение сотруднику («Офис» или
-- объект в полях employees, признак personalPinSql) получают период: valid_from — первое число
-- месяца начала (справочно; прошлый месяц окно переписывает в фиксации сразу), valid_to — первое
-- число последнего месяца действия или NULL (бессрочно). После фиксации месяца valid_to ночной
-- планировщик снимает назначение, как «Снять» в окне.
--
-- Личный период — отдельная таблица timesheet_window_pin_periods: действует, только пока у
-- сотрудника живое назначение из окна (personalPinSql); строка без него ни на что не влияет.
-- Колонки пользователя нет — автор в аудите TIMESHEET_OFFICE_UPDATED (audit:user-fk не меняется).
--
-- valid_from у отделов — с DEFAULT (текущий месяц по МСК): INSERT, не знающий колонки (старый
-- бэкенд в окне деплоя), не падает.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: новый бэкенд читает колонки и таблицу, старому они не мешают.
-- Повторный запуск безопасен и данные не меняет.

BEGIN;

ALTER TABLE public.timesheet_office_departments
  ADD COLUMN IF NOT EXISTS valid_from date,
  ADD COLUMN IF NOT EXISTS valid_to   date;

-- Существующим отделам — месяц постановки «Офиса» по МСК.
UPDATE public.timesheet_office_departments
   SET valid_from = date_trunc('month', created_at AT TIME ZONE 'Europe/Moscow')::date
 WHERE valid_from IS NULL;

ALTER TABLE public.timesheet_office_departments
  ALTER COLUMN valid_from SET DEFAULT (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow'))::date,
  ALTER COLUMN valid_from SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'timesheet_office_departments_period_check') THEN
    ALTER TABLE public.timesheet_office_departments
      ADD CONSTRAINT timesheet_office_departments_period_check
      CHECK (
        valid_from = date_trunc('month', valid_from)::date
        AND (valid_to IS NULL OR (valid_to = date_trunc('month', valid_to)::date AND valid_to >= valid_from))
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.timesheet_window_pin_periods (
  employee_id integer PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  valid_from  date NOT NULL,
  valid_to    date NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT timesheet_window_pin_periods_period_check CHECK (
    valid_from = date_trunc('month', valid_from)::date
    AND (valid_to IS NULL OR (valid_to = date_trunc('month', valid_to)::date AND valid_to >= valid_from))
  )
);

COMMENT ON TABLE public.timesheet_window_pin_periods IS
  'Период личного назначения из окна «Режим табелирования» (Офис или объект): действует, пока у сотрудника назначение из окна; см. миграцию 392';

-- Текущим личным назначениям — месяц постановки по МСК, бессрочно (условие — personalPinSql).
INSERT INTO public.timesheet_window_pin_periods (employee_id, valid_from)
SELECT e.id, date_trunc('month', e.timesheet_export_set_at AT TIME ZONE 'Europe/Moscow')::date
  FROM public.employees e
 WHERE e.timesheet_export_set_by IS NULL
   AND e.timesheet_export_set_at IS NOT NULL
   AND ((e.timesheet_export_mode IS NOT DISTINCT FROM 'current_activity' AND e.timesheet_export_object_id IS NULL)
     OR (e.timesheet_export_mode IS NOT DISTINCT FROM 'object' AND e.timesheet_export_object_id IS NOT NULL))
ON CONFLICT (employee_id) DO NOTHING;

-- Проверка схемы: ADD COLUMN IF NOT EXISTS и CREATE TABLE IF NOT EXISTS уже существующее не сверяют.
DO $$
DECLARE
  v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'timesheet_office_departments'
     AND (
       (column_name = 'valid_from' AND data_type = 'date' AND is_nullable = 'NO' AND column_default IS NOT NULL)
       OR (column_name = 'valid_to' AND data_type = 'date' AND is_nullable = 'YES')
     );
  IF v_count <> 2 THEN
    RAISE EXCEPTION '392: колонки периода timesheet_office_departments не совпадают со схемой (%/2)', v_count;
  END IF;

  SELECT count(*) INTO v_count
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'timesheet_window_pin_periods'
     AND (
       (column_name = 'employee_id' AND data_type = 'integer' AND is_nullable = 'NO')
       OR (column_name = 'valid_from' AND data_type = 'date' AND is_nullable = 'NO')
       OR (column_name = 'valid_to' AND data_type = 'date' AND is_nullable = 'YES')
       OR (column_name = 'updated_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'NO')
     );
  IF v_count <> 4 THEN
    RAISE EXCEPTION '392: колонки timesheet_window_pin_periods не совпадают со схемой (%/4)', v_count;
  END IF;

  SELECT count(*) INTO v_count
    FROM pg_constraint c
   WHERE c.conrelid = 'public.timesheet_window_pin_periods'::regclass
     AND c.contype = 'f'
     AND c.confrelid = 'public.employees'::regclass
     AND c.confdeltype = 'c';
  IF v_count <> 1 THEN
    RAISE EXCEPTION '392: нет FK timesheet_window_pin_periods.employee_id → employees ON DELETE CASCADE';
  END IF;
END $$;

COMMIT;
