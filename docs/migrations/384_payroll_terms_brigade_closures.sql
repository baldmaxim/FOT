-- 384_payroll_terms_brigade_closures.sql
-- Перевод в бригаду закрывает оклад (решение пользователя 27.11.2026): при переводе из отдела (не бригады) в бригаду
-- условия оплаты, действующие на дату перевода и начатые раньше неё, закрываются днём перед переводом — дальше
-- бригадника считает выработка по КТУ. Условия с датой перевода и позже не трогаются (оклад, назначенный бригаднику
-- заранее). Перевод из бригады в бригаду оклад не трогает.
--
-- Таблица — след автоматического закрытия: правка перевода (дата, отдел) и отмена перевода во вкладке «Переводы»
-- табеля возвращают закрытой строке прежний срок (previous_to), если её после закрытия не правили (effective_to всё
-- ещё closed_to) и возврат не пересечёт другие условия. Возвращённые строки отсюда удаляются.
--
-- assignment_id — назначение в бригаду (employee_assignments), которое закрыло условия; удаление назначения или
-- строки условий удаляет и след (CASCADE). created_by — учётка, сделавшая перевод (app_auth.users, как
-- employee_assignments.created_by: перевод пишет тот же id), авторская колонка с NULL: ON DELETE SET NULL без DEFAULT
-- (политика 284/285, стережёт npm run audit:user-fk).
--
-- Применять ДО деплоя бэкенда. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS public.payroll_terms_brigade_closures (
  id bigserial PRIMARY KEY,
  employee_id integer NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL REFERENCES public.employee_assignments(id) ON DELETE CASCADE,
  terms_id bigint NOT NULL REFERENCES public.payroll_compensation_terms(id) ON DELETE CASCADE,
  closed_to date NOT NULL,
  previous_to date,
  created_by uuid REFERENCES app_auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payroll_terms_brigade_closures_uniq UNIQUE (assignment_id, terms_id)
);

CREATE INDEX IF NOT EXISTS payroll_terms_brigade_closures_terms_idx
  ON public.payroll_terms_brigade_closures (terms_id);

COMMENT ON TABLE public.payroll_terms_brigade_closures IS
  'Условия оплаты, закрытые переводом из отдела в бригаду: правка или отмена перевода возвращает previous_to.';

COMMIT;
