-- 417_hiring_request_pause.sql
-- Этап «Приостановлена» у заявки на поиск (решение 15.12.2026). Отдел подбора приостанавливает заявку с датой (можно
-- задним числом), указывает, кто приостановил (сотрудник), и причину; «Возобновить» возвращает на прежний этап.
-- Дни паузы не входят в «дни в работе», дедлайн при возобновлении сдвигается на длину паузы.
--
-- Применять: через раннер (scripts/deploy-server.sh migrate) или psql "$DATABASE_URL" -f docs/migrations/417_hiring_request_pause.sql
-- Порядок: строго 417 → бэкенд → фронтенд. Бэкенд без 417 отдаёт 500 на всей доске заявок: список, карточка и аналитика
-- считают «дни в работе» по таблице пауз. Старый бэкенд с 417 работает как раньше (пауз до нового фронта нет).
-- Идемпотентна: ограничения пересоздаются, таблица и индексы — IF NOT EXISTS; данные заявок не меняются.

BEGIN;

ALTER TABLE public.hiring_requests DROP CONSTRAINT IF EXISTS hiring_requests_stage_check;
ALTER TABLE public.hiring_requests
  ADD CONSTRAINT hiring_requests_stage_check CHECK (stage IN (
    'new', 'in_progress', 'interview', 'offer', 'closed', 'cancelled', 'rework', 'paused'));

ALTER TABLE public.hiring_request_events DROP CONSTRAINT IF EXISTS hiring_request_events_kind_check;
ALTER TABLE public.hiring_request_events
  ADD CONSTRAINT hiring_request_events_kind_check CHECK (kind IN (
    'comment', 'link', 'stage_change', 'assign', 'unassign', 'rework', 'resubmit',
    'urgent', 'candidate', 'file', 'approve', 'finalize', 'unfinalize', 'pause', 'resume'));

-- Периоды паузы: история (кто, когда, почему, сдвиг дедлайна) и вычет дней из «дней в работе».
-- created_by — кто внёс паузу (автор, NOT NULL → надгробие при удалении учётки, политика 284/285);
-- resumed_by — кто возобновил (NULL до возобновления → SET NULL без DEFAULT).
-- paused_by_employee_id — кто приостановил подбор по делу (выбирают в окне), сотрудник, не учётка.
CREATE TABLE IF NOT EXISTS public.hiring_request_pauses (
  id                    BIGSERIAL PRIMARY KEY,
  request_id            BIGINT NOT NULL REFERENCES public.hiring_requests(id) ON DELETE CASCADE,
  from_stage            TEXT NOT NULL CHECK (from_stage IN ('new', 'in_progress', 'interview', 'offer')),
  paused_on             DATE NOT NULL,
  paused_by_employee_id INTEGER NOT NULL REFERENCES public.employees(id),
  reason                TEXT,
  created_by            UUID NOT NULL DEFAULT '00000000-0000-0000-0000-00000000dead'::uuid
                          REFERENCES public.user_profiles(id) ON DELETE SET DEFAULT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resumed_on            DATE,
  resumed_by            UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  resumed_at            TIMESTAMPTZ,
  deadline_before       DATE,
  deadline_after        DATE,
  CONSTRAINT hiring_request_pauses_dates_check CHECK (resumed_on IS NULL OR resumed_on >= paused_on)
);

-- Открытая пауза у заявки одна: повторное «Приостановить» не создаст вторую.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_hiring_request_pause_open
  ON public.hiring_request_pauses(request_id) WHERE resumed_on IS NULL;
CREATE INDEX IF NOT EXISTS idx_hiring_request_pauses_req
  ON public.hiring_request_pauses(request_id, paused_on);

COMMENT ON TABLE public.hiring_request_pauses IS
  'Паузы заявок на подбор: с какого этапа, с какой даты, кто приостановил (сотрудник), причина, возобновление и сдвиг '
  'дедлайна. Дни паузы не входят в «дни в работе» заявки.';

COMMIT;
