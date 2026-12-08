-- Откат 400: «Расчёты по дням». Только пустая таблица: строки в ней — сотрудники, которым месяцы считаются по дням;
-- удаление вернуло бы их на часы задним числом. Есть строки — откат останавливается, сначала решить по их суммам.
-- Бэкенд с 400 без таблицы падает в каждом расчёте «К выплате (ФОТ)»: откатывать его раньше (или вместе).
BEGIN;
DO $$
DECLARE
  rows_count INTEGER;
BEGIN
  IF to_regclass('public.payroll_salary_by_days') IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*) INTO rows_count FROM public.payroll_salary_by_days;
  IF rows_count > 0 THEN
    RAISE EXCEPTION 'payroll_salary_by_days: % строк — откат остановлен, их месяцы вернулись бы на часы', rows_count;
  END IF;
END $$;
DROP TABLE IF EXISTS payroll_salary_by_days;
COMMIT;
