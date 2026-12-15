-- Откат 421: снять ключ «Взаиморасчёты» у учёток списка «Зарплаты» — снова только просмотр, как после 416.
-- Ключ, выданный вручную учётке не из списка, не трогается. Регистр и решения бухгалтеров не меняются.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.payroll_settlement_access') IS NULL THEN
    RETURN;
  END IF;
  DELETE FROM payroll_settlement_access WHERE user_id IN (SELECT user_id FROM payroll_section_access);
  COMMENT ON TABLE payroll_settlement_access IS
    'Взаиморасчёты «Зарплаты»: кому можно закреплять месяц, проводить перерасчёты, зачитывать и переносить (плюс к правке «Ведомостей 1С»). После выкатки пусто — ключ выключен. Миграция 416.';
END $$;
COMMIT;
