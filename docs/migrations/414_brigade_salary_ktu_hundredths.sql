-- 414_brigade_salary_ktu_hundredths.sql
-- «Табель → Зарплата по объектам»: КТУ с сотыми (1,56), решение 15.12.2026.
--
-- brigade_salary_ktu.ktu: numeric(2,1) → numeric(3,2). Пределы прежние (CHECK 0…2,2), шаг — 0,01. Прежние значения
-- переходят без изменений (1.5 → 1.50). Без этой миграции PostgreSQL молча округлил бы 1,56 до 1,6.
--
-- brigade_salary_results.format: 3 — веса в сотых КТУ × минуты (новые фиксации). Сохранённые format 2 (веса в десятых)
-- остаются как есть и не пересчитываются: бэкенд читает их веса × 10. Отпечаток ввода (inputs_hash) у КТУ, кратных
-- 0,1, прежний — закрытые месяцы не пересчитываются.
--
-- Совместимость: прежний бэкенд с новой колонкой работает (пишет '1.5', читает '1.50' → 15 десятых). Новый бэкенд
-- без этой миграции — нет. Применять ДО деплоя бэкенда. Идемпотентно: повтор ничего не меняет.

BEGIN;

ALTER TABLE public.brigade_salary_ktu ALTER COLUMN ktu TYPE numeric(3,2);

COMMENT ON TABLE public.brigade_salary_ktu IS
  'КТУ рабочего в бригаде за месяц, 0,00…2,20 с шагом 0,01. Нет строки — 1,0.';

ALTER TABLE public.brigade_salary_results DROP CONSTRAINT IF EXISTS brigade_salary_results_format;
ALTER TABLE public.brigade_salary_results
  ADD CONSTRAINT brigade_salary_results_format CHECK (format IN (1, 2, 3));

COMMENT ON COLUMN public.brigade_salary_results.format IS
  '1 — расчёт до 336 (одна выработка на бригаду), 2 — по объектам, веса в десятых КТУ × минуты (читаются × 10), '
  '3 — по объектам, веса в сотых КТУ × минуты (414).';

COMMIT;
