-- 401_hiring_onboarding_route.sql
-- Бланк приёма по регламенту (решение 09.12.2026): рекрутер запускает «Согласовать оффер» до предложения кандидату →
-- руководитель заполняет бланк → согласующий (Чепиков П.В.) согласует, возвращает или не согласует → рекрутер отмечает
-- «Принял оффер» / «Отказался» → руководитель ОУП назначает кадровика, дату и время оформления → «Оформлен».
--
-- Применять: psql "$DATABASE_URL" -f docs/migrations/401_hiring_onboarding_route.sql
-- Порядок: 399 → 400 → 401 → бэкенд → фронтенд. Идемпотентна: повтор ничего не меняет (настройку согласующего тоже).

BEGIN;

-- ── Новые поля бланка ───────────────────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.hiring_onboarding_forms
  -- Кого известили о бланке на согласовании. Решает текущий согласующий из настроек; при его замене тик напоминаний
  -- переписывает поле и извещает нового. Удалили учётку — NULL (политика 284/285: авторство в NULL-колонке без DEFAULT).
  ADD COLUMN IF NOT EXISTS approver_user_id  uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  -- Дата и время оформления (назначает руководитель ОУП); вводится и показывается по Москве.
  ADD COLUMN IF NOT EXISTS onboarding_at     timestamptz,
  -- Когда рекрутер отметил «Принял оффер»: с этого момента бланк видят ИТ.
  ADD COLUMN IF NOT EXISTS offer_accepted_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_hiring_onboarding_forms_approver ON public.hiring_onboarding_forms(approver_user_id);

-- ── Статусы, события, напоминания ───────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.hiring_onboarding_forms DROP CONSTRAINT IF EXISTS hiring_onboarding_forms_status_check;
ALTER TABLE public.hiring_onboarding_forms
  ADD CONSTRAINT hiring_onboarding_forms_status_check CHECK (status IN (
    'awaiting_manager', 'submitted', 'returned', 'rejected', 'approved',
    'offer_accepted', 'scheduled', 'completed', 'cancelled'));

ALTER TABLE public.hiring_onboarding_events DROP CONSTRAINT IF EXISTS hiring_onboarding_events_kind_check;
ALTER TABLE public.hiring_onboarding_events
  ADD CONSTRAINT hiring_onboarding_events_kind_check CHECK (kind IN (
    'created', 'saved', 'date_changed', 'submitted', 'returned', 'rejected', 'approved', 'approver_changed',
    'offer_accepted', 'offer_declined', 'start_date_changed', 'scheduled', 'rescheduled', 'responsible_changed',
    'manager_changed', 'completed', 'cancelled', 'reminder'));

ALTER TABLE public.hiring_onboarding_reminder_log DROP CONSTRAINT IF EXISTS hiring_onboarding_reminder_log_kind_check;
ALTER TABLE public.hiring_onboarding_reminder_log
  ADD CONSTRAINT hiring_onboarding_reminder_log_kind_check CHECK (kind IN ('day_before', 'schedule_day_before'));

-- ── Один живой бланк на кандидата ───────────────────────────────────────────────────────────────────────────────
-- «Не согласован» и «Отменён» нового бланка не блокируют; оформленный — блокирует (сотрудник уже принят).

DROP INDEX IF EXISTS public.uq_hiring_onboarding_forms_live_candidate;
CREATE UNIQUE INDEX uq_hiring_onboarding_forms_live_candidate
  ON public.hiring_onboarding_forms(candidate_id)
  WHERE status NOT IN ('cancelled', 'rejected') AND candidate_id IS NOT NULL;

COMMENT ON TABLE public.hiring_onboarding_forms IS
  'Бланк заявки на приём на работу (приказ №2, приложение 1): заполняет руководитель, согласует заместитель '
  'генерального директора (system_settings.hiring_onboarding_approver_employee_id), оформление назначает руководитель ОУП.';

-- ── Согласующий ─────────────────────────────────────────────────────────────────────────────────────────────────
-- Чепиков П.В. (решение 09.12.2026: Владимирова И.В. в FOT нет). Замена на время отпуска — UPDATE этой строки.

INSERT INTO public.system_settings (key, value, description)
VALUES ('hiring_onboarding_approver_employee_id', '2063',
        'Согласующий бланков приёма на работу: employees.id (работающий, с одобренной учёткой)')
ON CONFLICT (key) DO NOTHING;

COMMIT;
