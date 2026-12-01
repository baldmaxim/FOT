-- Периоды ГПХ по таблице договоров (решение пользователя 01.12.2026).
-- «Зарплата → Расчёты»: в месяце ГПХ «Сумма» = ведомости выплаты 1С. У шестерых сотрудников с 01.09.2026 стоит
-- трудовой договор (версии 1529–1534), а 1С за октябрь платит им видом «ГПХ», как в таблице договоров.
-- Июль–сентябрь не трогаем (сентябрь ЗУП начислила окладом по трудовому). С октября — по таблице:
--   Гезалов (437)    с 01.10 ГПХ 160 000 (№36), без даты окончания
--   Зацепин (5824)   с 01.10 ГПХ 170 000 (№29, №44), без даты окончания
--   Лукьянова (8909) 01.09–30.11 ГПХ 150 000 (№30, 35, 43); с 01.12 трудовой 150 000 (прежняя версия сдвигается)
--   Бестаев (2459)   октябрь ГПХ 130 000 (№24); с 01.11 трудовой 130 000
--   Мирзоев (13377)  октябрь–ноябрь ГПХ 130 000 (№37); с 01.12 трудовой 130 000
--   Баллиев (13379)  октябрь ГПХ 150 000 (№23); с 01.11 трудовой 160 000
-- Новые версии копируют прочие поля прежней (категория, учёт времени, округление, ставки). Блок «Пересчёт» не пишется,
-- аудита нет. Оклад меняется только у Баллиева за октябрь (160 000 → 150 000, решение пользователя 01.12.2026): его
-- листок, «Свод» и «Табель → Зарплата» за октябрь считаются от 150 000; «Сумма» в «Расчётах» — из ведомостей 1С.
--
-- Всё или ничего: прежние версии — по id и текущему состоянию (сверено с продом 01.12.2026). Повторный запуск —
-- NOTICE «уже применено», без изменений; любое другое состояние — исключение и откат.
--
-- Запуск на сервере в одной сессии:
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i gph-periods-from-table-2026-12.sql
--   (сверить итог: 23 версии у шестерых, 9 новых) → COMMIT;  иначе ROLLBACK;
-- COMMIT в файле нет намеренно.

BEGIN;
SET LOCAL idle_in_transaction_session_timeout = '3min';
LOCK TABLE payroll_compensation_terms IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE gph_base (
  term_id     bigint PRIMARY KEY,
  employee_id integer NOT NULL,
  salary      numeric(12,2) NOT NULL,
  new_from    date NOT NULL,
  new_to      date
) ON COMMIT DROP;

INSERT INTO gph_base VALUES
  (1533, 437,   160000.00, DATE '2026-09-01', DATE '2026-09-30'),
  (1530, 5824,  170000.00, DATE '2026-09-01', DATE '2026-09-30'),
  (1534, 8909,  150000.00, DATE '2026-12-01', NULL),
  (1529, 2459,  130000.00, DATE '2026-09-01', DATE '2026-09-30'),
  (1531, 13377, 130000.00, DATE '2026-09-01', DATE '2026-09-30'),
  (1532, 13379, 160000.00, DATE '2026-09-01', DATE '2026-09-30');

CREATE TEMP TABLE gph_new (
  base_id       bigint NOT NULL,
  effective_from date NOT NULL,
  effective_to   date,
  contract_type  text NOT NULL,
  salary         numeric(12,2) NOT NULL,
  reason         text NOT NULL
) ON COMMIT DROP;

INSERT INTO gph_new VALUES
  (1533, DATE '2026-10-01', NULL,              'gph',   160000.00, 'Договор ГПХ №36 (октябрь–декабрь 2026)'),
  (1530, DATE '2026-10-01', NULL,              'gph',   170000.00, 'Договоры ГПХ №29 (сентябрь–октябрь), №44 (ноябрь–декабрь 2026); сентябрь — трудовой, как в 1С'),
  (1534, DATE '2026-09-01', DATE '2026-11-30', 'gph',   150000.00, 'Договоры ГПХ №30 (сентябрь), №35 (октябрь), №43 (ноябрь 2026)'),
  (1529, DATE '2026-10-01', DATE '2026-10-31', 'gph',   130000.00, 'Договор ГПХ №24 (август–октябрь 2026); сентябрь — трудовой, как в 1С'),
  (1529, DATE '2026-11-01', NULL,              'labor', 130000.00, 'Трудовой договор после ГПХ по таблице договоров'),
  (1531, DATE '2026-10-01', DATE '2026-11-30', 'gph',   130000.00, 'Договор ГПХ №37 (октябрь–ноябрь 2026)'),
  (1531, DATE '2026-12-01', NULL,              'labor', 130000.00, 'Трудовой договор после ГПХ по таблице договоров'),
  (1532, DATE '2026-10-01', DATE '2026-10-31', 'gph',   150000.00, 'Договор ГПХ №23 (август–октябрь 2026); сентябрь — трудовой, как в 1С'),
  (1532, DATE '2026-11-01', NULL,              'labor', 160000.00, 'Трудовой договор после ГПХ по таблице договоров');

DO $$
DECLARE
  ready   integer;
  applied integer;
  done    integer;
  base_n  integer := (SELECT count(*) FROM gph_base);
  new_n   integer := (SELECT count(*) FROM gph_new);
  inserted integer;
BEGIN
  -- Прежнее состояние: трудовой с 01.09.2026 без даты окончания, оклад как сверено.
  SELECT count(*) INTO ready
    FROM gph_base b
    JOIN payroll_compensation_terms t ON t.id = b.term_id AND t.employee_id = b.employee_id
   WHERE t.contract_type = 'labor' AND t.calc_type = 'salary' AND t.monthly_salary = b.salary
     AND t.effective_from = DATE '2026-09-01' AND t.effective_to IS NULL;

  -- Уже применено: прежние версии в новом виде и все новые версии на месте.
  SELECT count(*) INTO applied
    FROM gph_base b
    JOIN payroll_compensation_terms t ON t.id = b.term_id AND t.employee_id = b.employee_id
   WHERE t.contract_type = 'labor' AND t.monthly_salary = b.salary
     AND t.effective_from = b.new_from AND t.effective_to IS NOT DISTINCT FROM b.new_to;
  SELECT count(*) INTO done
    FROM gph_new n
    JOIN gph_base b ON b.term_id = n.base_id
    JOIN payroll_compensation_terms t ON t.employee_id = b.employee_id
     AND t.effective_from = n.effective_from AND t.effective_to IS NOT DISTINCT FROM n.effective_to
     AND t.contract_type = n.contract_type AND t.monthly_salary = n.salary;

  IF applied = base_n AND done = new_n THEN
    RAISE NOTICE 'уже применено: изменений нет';
    RETURN;
  END IF;
  IF ready <> base_n OR done <> 0 THEN
    RAISE EXCEPTION 'состояние не то: прежних версий % из %, новых уже есть %', ready, base_n, done;
  END IF;

  -- Сначала сужаем/сдвигаем прежние версии, потом вставляем — иначе payroll_terms_no_overlap.
  UPDATE payroll_compensation_terms t
     SET effective_from = b.new_from, effective_to = b.new_to, updated_at = now()
    FROM gph_base b
   WHERE t.id = b.term_id;

  INSERT INTO payroll_compensation_terms
         (employee_id, organization_id, staff_category, calc_type, monthly_salary, hourly_rate, staff_units,
          time_accounting_mode, accounting_period_months, effective_from, effective_to, change_reason,
          bonus_amount, housing_compensation, travel_compensation, communication_compensation, deduction_amount,
          proration_rounding, contract_type)
  SELECT t.employee_id, t.organization_id, t.staff_category, t.calc_type, n.salary, NULL, t.staff_units,
         t.time_accounting_mode, t.accounting_period_months, n.effective_from, n.effective_to, n.reason,
         t.bonus_amount, t.housing_compensation, t.travel_compensation, t.communication_compensation, t.deduction_amount,
         t.proration_rounding, n.contract_type
    FROM gph_new n
    JOIN payroll_compensation_terms t ON t.id = n.base_id;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted <> new_n THEN
    RAISE EXCEPTION 'вставлено % версий вместо %', inserted, new_n;
  END IF;
  RAISE NOTICE 'применено: сдвинуто % версий, добавлено %', base_n, inserted;
END $$;

-- Итог для сверки: должно быть 23 версии (Гезалов 4, Зацепин 4, Лукьянова 2, Бестаев 5, Мирзоев 4, Баллиев 4).
SELECT e.full_name, t.id, t.contract_type, t.monthly_salary::text AS salary,
       t.effective_from, t.effective_to, t.change_reason
  FROM payroll_compensation_terms t
  JOIN employees e ON e.id = t.employee_id
 WHERE t.employee_id IN (437, 5824, 8909, 2459, 13377, 13379)
 ORDER BY e.full_name, t.effective_from;
