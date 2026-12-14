-- 408_hiring_onboarding_hr_review.sql
-- Бланк приёма: проверка кадров перед согласующим (решение 10.12.2026). Руководитель отправляет бланк → «На проверке у
-- кадров» (hr_review) → кадровый админ или админ «Передать на согласование» (→ submitted, согласующему) или «Вернуть на
-- доработку» (→ returned, руководителю). Отклонить кадры не могут. После возврата согласующим — снова через кадры.
--
-- Применять: psql "$DATABASE_URL" -f docs/migrations/408_hiring_onboarding_hr_review.sql
-- Порядок: 408 → бэкенд → фронтенд. Бэкенд без 408 падает на отправке бланка (CHECK статуса).
-- Идемпотентна: ограничения пересоздаются, данные не меняются (бланков в hr_review до неё быть не может).

BEGIN;

ALTER TABLE public.hiring_onboarding_forms DROP CONSTRAINT IF EXISTS hiring_onboarding_forms_status_check;
ALTER TABLE public.hiring_onboarding_forms
  ADD CONSTRAINT hiring_onboarding_forms_status_check CHECK (status IN (
    'awaiting_manager', 'hr_review', 'submitted', 'returned', 'rejected', 'approved',
    'offer_accepted', 'scheduled', 'completed', 'cancelled'));

-- hr_checked — «Проверено кадрами, передан на согласование». Возврат кадрами — прежний returned с комментарием.
ALTER TABLE public.hiring_onboarding_events DROP CONSTRAINT IF EXISTS hiring_onboarding_events_kind_check;
ALTER TABLE public.hiring_onboarding_events
  ADD CONSTRAINT hiring_onboarding_events_kind_check CHECK (kind IN (
    'created', 'saved', 'date_changed', 'submitted', 'hr_checked', 'returned', 'rejected', 'approved',
    'approver_changed', 'offer_accepted', 'offer_declined', 'start_date_changed', 'scheduled', 'rescheduled',
    'responsible_changed', 'manager_changed', 'completed', 'cancelled', 'reminder'));

COMMENT ON TABLE public.hiring_onboarding_forms IS
  'Бланк заявки на приём на работу (приказ №2, приложение 1): заполняет руководитель, проверяют кадры (кадровый админ '
  'или админ), согласует заместитель генерального директора (system_settings.hiring_onboarding_approver_employee_id), '
  'оформление назначает руководитель ОУП.';

COMMIT;
