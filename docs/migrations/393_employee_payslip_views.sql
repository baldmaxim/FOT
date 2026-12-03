-- 393_employee_payslip_views.sql
-- Расчётный лист в ЛК: первый просмотр сотрудником (дата и время) — показывается ему самому и в окне «Расчётные листы»
-- на «Расчётах». Пишет только ЛК (POST /api/my-payslip/:month/viewed), когда показал готовый листок; повтор время не
-- меняет (ON CONFLICT DO NOTHING). Окно «Расчётные листы» не пишет.
--
-- Какой месяц виден сотруднику (решение 03.12.2026): только ПОСЛЕДНИЙ отмеченный в employee_payslip_months (353).
-- Отмечает зарплатный отдел кнопкой «Показать сотрудникам» в окне «Расчётные листы» (новый месяц — source 'fot');
-- май–август остаются '1c'. То же SQL:
--   Отметить:  INSERT INTO employee_payslip_months (month, source) VALUES ('2026-10-01', 'fot') ON CONFLICT (month) DO NOTHING;
--   Снять:     DELETE FROM employee_payslip_months WHERE month = '2026-10-01' AND source = 'fot';
--   Месяцы '1c' не снимать: повторный показ записал бы их 'fot' — сотрудник увидел бы расчёт ФОТ вместо сумм 1С.
-- Кто видит страницу — как в 353: список employee_payslip_access (Есенов, Пашаева) или всем:
--   UPDATE system_settings SET value = 'true', updated_at = NOW() WHERE key = 'employee_payslip_for_all';
-- Миграция доступ не расширяет и месяцы не отмечает.
--
-- employee_id — владение (строка принадлежит сотруднику): ON DELETE CASCADE. Ссылок на user_profiles / app_auth.users
-- нет (audit:user-fk не затронут).
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: новый бэкенд читает таблицу в каждом листке. Повторный запуск безопасен.

BEGIN;

CREATE TABLE IF NOT EXISTS public.employee_payslip_views (
  employee_id integer NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  viewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, month)
);

-- Окно «Расчётные листы» читает просмотры месяца по всем сотрудникам.
CREATE INDEX IF NOT EXISTS employee_payslip_views_month_idx ON public.employee_payslip_views (month);

COMMENT ON TABLE public.employee_payslip_views IS
  'Расчётный лист в ЛК: первый просмотр сотрудником за месяц (пишет только ЛК, повтор не меняет).';

COMMIT;
