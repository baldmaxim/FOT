-- Откат 420: «Блокировка премии». Только пустая таблица: строки в ней — сотрудники, чей остаток 1С не должна платить;
-- удаление открыло бы его выплату. Есть строки — откат останавливается, сначала снять блоки в «Справочнике».
-- Бэкенд с 420 без таблицы падает в каждом запросе 1С остатка: откатывать его раньше (или вместе).
BEGIN;
DO $$
DECLARE
  rows_count INTEGER;
BEGIN
  IF to_regclass('public.payroll_remainder_blocks') IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*) INTO rows_count FROM public.payroll_remainder_blocks;
  IF rows_count > 0 THEN
    RAISE EXCEPTION 'payroll_remainder_blocks: % строк — откат остановлен, их остаток снова ушёл бы в 1С', rows_count;
  END IF;
END $$;
DROP TABLE IF EXISTS payroll_remainder_blocks;
COMMIT;
