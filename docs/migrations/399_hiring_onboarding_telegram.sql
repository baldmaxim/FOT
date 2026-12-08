-- 399: Telegram для руководителей + «Бланк заявки на приём на работу» (приказ №2 от 30.01.2026, приложение 1).
--
-- Telegram. Учётка привязывает свой чат кнопкой «Подключить Telegram»: одноразовая ссылка t.me/<бот>?start=<токен>
-- (в базе — только хэш токена, 15 минут). Сообщения уходят через очередь telegram_outbox: её наполняют FOT-уведомления
-- из белого списка (бланк приёма, заявления на согласование, «открылся период подачи табеля», «табель вернули»),
-- отправляет фоновый воркер на прод-хосте; строки одной группы, пришедшие подряд, уходят одним сообщением.
-- Без TELEGRAM_BOT_TOKEN в .env ничего не отправляется и кнопка не показывается.
--
-- Бланк приёма. Рекрутер отмечает «Принял оффер» с датой выхода → руководитель заполняет бланк в FOT → руководитель
-- отдела по управлению персоналом согласует (или возвращает) и назначает кадровика → кадровик «Оформлен».
-- Word собирается из полей бланка, сам файл не хранится.
-- После миграции функция ВЫКЛЮЧЕНА (hiring_onboarding_enabled = 'false'); включить:
--   UPDATE system_settings SET value = 'true', updated_at = NOW() WHERE key = 'hiring_onboarding_enabled';
-- ИТ-сотрудники видят бланки без зарплаты по галочке «Приём на работу» в «Назначениях сотрудников»
-- (employee_staff_tab_access, tab = 'onboarding'); после миграции галочек нет ни у кого.
--
-- «Ничьи» заявления (у сотрудника нет руководителя по структуре) — уведомление сотрудникам из
-- system_settings.leave_unowned_notify_employee_ids (решение 08.12.2026: Фетисова 2502, Андрусевич 148).
--
-- FK на учётку — политика 284/285 (npm run audit:user-fk): владение — CASCADE, исполнители/авторы в NULL-колонках —
-- SET NULL без DEFAULT.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Прежний бэкенд с ней работает. Повторный запуск безопасен.

BEGIN;

-- ── Telegram ─────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.user_telegram_links (
  user_id     uuid PRIMARY KEY REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  chat_id     bigint NOT NULL UNIQUE,
  tg_username text,
  linked_at   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.user_telegram_links IS
  'Привязка учётки FOT к приватному чату с ботом: один чат на учётку, чат у другой учётки переезжает.';

CREATE TABLE IF NOT EXISTS public.telegram_link_tokens (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_telegram_link_tokens_user ON public.telegram_link_tokens(user_id);

COMMENT ON TABLE public.telegram_link_tokens IS
  'Одноразовые токены ссылки «Подключить Telegram»: sha256 токена, срок 15 минут.';

CREATE TABLE IF NOT EXISTS public.telegram_outbox (
  id              bigserial PRIMARY KEY,
  -- Уведомление FOT, из которого строка: повторная постановка того же уведомления ничего не добавляет.
  notification_id uuid UNIQUE,
  user_id         uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  category        text NOT NULL CHECK (category IN ('hiring', 'leave', 'timesheet')),
  group_key       text NOT NULL,
  title           text NOT NULL,
  line            text NOT NULL,
  path            text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz,
  sent_at         timestamptz,
  failed_at       timestamptz,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text
);

CREATE INDEX IF NOT EXISTS idx_telegram_outbox_pending
  ON public.telegram_outbox(user_id, group_key, created_at)
  WHERE sent_at IS NULL AND failed_at IS NULL;

COMMENT ON TABLE public.telegram_outbox IS
  'Очередь Telegram: строки одной группы (user_id, group_key) уходят одним сообщением, когда минуту нет новых.';

-- ── Бланк заявки на приём на работу ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.hiring_onboarding_forms (
  id                  bigserial PRIMARY KEY,
  -- Кандидата удаляют насовсем — бланк остаётся документом (ФИО, должность, отдел — снимки ниже).
  request_id          bigint REFERENCES public.hiring_requests(id) ON DELETE SET NULL,
  candidate_id        bigint REFERENCES public.hiring_candidates(id) ON DELETE SET NULL,
  status              text NOT NULL DEFAULT 'awaiting_manager'
                        CHECK (status IN ('awaiting_manager', 'submitted', 'returned', 'approved', 'completed', 'cancelled')),
  manager_user_id     uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  created_by          uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  submitted_by        uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  decided_by          uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  responsible_user_id uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  completed_by        uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  cancelled_by        uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  -- Пункты бланка.
  start_date          date NOT NULL,
  contract_type       text CHECK (contract_type IN ('labor', 'gph', 'fixed_term')),
  department_id       uuid REFERENCES public.org_departments(id) ON DELETE SET NULL,
  department_name     text,
  employee_full_name  text NOT NULL,
  position_title      text,
  reports_to          text,
  schedule_type       text CHECK (schedule_type IN (
                        '5_2_holidays', '5_2_2sat', '5_2_2sat_holidays', '5_2_1sat_holidays', '6_1', '7_0')),
  work_time_from      time,
  work_time_to        time,
  lunch_text          text,
  work_place_type     text CHECK (work_place_type IN ('office', 'object')),
  work_place_text     text,
  probation_type      text CHECK (probation_type IN ('3m', 'other')),
  probation_text      text,
  salary_probation    numeric(12,2) CHECK (salary_probation >= 0),
  salary_main         numeric(12,2) CHECK (salary_main >= 0),
  salary_base_part    numeric(12,2) CHECK (salary_base_part >= 0),
  salary_bonus_part   numeric(12,2) CHECK (salary_bonus_part >= 0),
  extra_travel        boolean NOT NULL DEFAULT false,
  extra_mobile        boolean NOT NULL DEFAULT false,
  extra_workwear      boolean NOT NULL DEFAULT false,
  extra_other         text,
  -- Маршрут.
  return_comment      text,
  cancel_reason       text,
  submitted_at        timestamptz,
  decided_at          timestamptz,
  completed_at        timestamptz,
  cancelled_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Один живой бланк на кандидата; отменённые не мешают завести новый.
CREATE UNIQUE INDEX IF NOT EXISTS uq_hiring_onboarding_forms_live_candidate
  ON public.hiring_onboarding_forms(candidate_id)
  WHERE status <> 'cancelled' AND candidate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hiring_onboarding_forms_status  ON public.hiring_onboarding_forms(status);
CREATE INDEX IF NOT EXISTS idx_hiring_onboarding_forms_manager ON public.hiring_onboarding_forms(manager_user_id);
CREATE INDEX IF NOT EXISTS idx_hiring_onboarding_forms_start   ON public.hiring_onboarding_forms(start_date);

COMMENT ON TABLE public.hiring_onboarding_forms IS
  'Бланк заявки на приём на работу (приказ №2, приложение 1): заполняет руководитель, согласует руководитель ОУП, оформляет кадровик.';

CREATE TABLE IF NOT EXISTS public.hiring_onboarding_events (
  id             bigserial PRIMARY KEY,
  form_id        bigint NOT NULL REFERENCES public.hiring_onboarding_forms(id) ON DELETE CASCADE,
  author_user_id uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  kind           text NOT NULL CHECK (kind IN (
                   'created', 'saved', 'date_changed', 'submitted', 'returned', 'approved', 'responsible_changed',
                   'manager_changed', 'completed', 'cancelled', 'reminder')),
  -- Без сумм: историю видят и ИТ, которым зарплата не показывается.
  body           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hiring_onboarding_events_form ON public.hiring_onboarding_events(form_id, created_at);

CREATE TABLE IF NOT EXISTS public.hiring_onboarding_reminder_log (
  form_id    bigint NOT NULL REFERENCES public.hiring_onboarding_forms(id) ON DELETE CASCADE,
  -- Дата выхода в ключе: руководитель её правит — новая дата, новое напоминание.
  start_date date NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('day_before')),
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (form_id, start_date, kind)
);

-- Галочка ИТ «Приём на работу» (миграция 351: персональные галочки вкладок).
ALTER TABLE public.employee_staff_tab_access DROP CONSTRAINT IF EXISTS employee_staff_tab_access_tab_check;
ALTER TABLE public.employee_staff_tab_access
  ADD CONSTRAINT employee_staff_tab_access_tab_check CHECK (tab IN ('dormitory', 'deductions', 'onboarding'));

-- Ключ вкладки. Ролями не выдаётся: доступ считает сервис (флаг + отдел кадров, кадровый админ, админ, галочка,
-- руководитель или создатель бланка), поэтому строк role_page_access нет.
INSERT INTO access_pages (
  key, label, group_code, group_label, area, surface,
  supports_edit, requires_data_scope, requires_employee_variant,
  sort_order, is_active, is_system
)
VALUES
  ('/staff-control/onboarding', 'Управление кадрами — Приём на работу', 'work', 'Управление',
   'admin', 'technical', false, false, false, 106, true, true)
ON CONFLICT (key) DO UPDATE SET
  label         = EXCLUDED.label,
  group_code    = EXCLUDED.group_code,
  group_label   = EXCLUDED.group_label,
  area          = EXCLUDED.area,
  surface       = EXCLUDED.surface,
  supports_edit = EXCLUDED.supports_edit,
  sort_order    = EXCLUDED.sort_order,
  is_active     = EXCLUDED.is_active;

INSERT INTO public.system_settings (key, value, description)
VALUES
  ('hiring_onboarding_enabled', 'false',
   'Бланк заявки на приём на работу: true — вкладка «Приём на работу», «Принял оффер» и напоминания включены'),
  ('leave_unowned_notify_employee_ids', '2502,148',
   'Кому уведомление о заявлении без руководителя по структуре: employees.id через запятую')
ON CONFLICT (key) DO NOTHING;

COMMIT;
