-- 395: журнал приёма ведомостей 1С по API и снятие в ФОТ ведомости, которой в 1С нет (решение пользователя 03.12.2026).
--
-- payroll_1c_payout_api_receipts — что 1С прислала и что ответил ФОТ: одна строка — одна ведомость одного запроса
-- (POST /payroll/payouts, в том числе dry_run, 409 и 400, и POST /payroll/payouts/cancel). Ошибка разбора XML — одна
-- строка без ведомости (doc_guid NULL). Пишется после транзакции приёма отдельным запросом: отклонённый пакет тоже
-- оставляет след. По журналу «Сверка с 1С» сравнивает последнюю присылку каждой ведомости с тем, что лежит в ФОТ.
-- ФИО, суммы строк, предупреждения по строкам и тело XML не хранятся — только реквизиты, итог, число и сумма строк,
-- отпечаток тела; message — отказ или отличия ведомости (версия, итог, вид, месяц, число строк).
--
-- payroll_1c_payout_api_states.cancel_source — кто снял ведомость: 1c (отмена, пометка удаления, не проведена) или fot
-- («Снять — нет в 1С» в «Сверке с 1С»). Снятую в ФОТ 1С возвращает той же версией: значит, в 1С она есть. Значение
-- читается только у снятой (state = cancelled); CHECK без привязки к state — прежний бэкенд, пока работает после
-- миграции, возвращает ведомость (restore, откат), не трогая колонку, и не должен падать.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: новый бэкенд пишет cancel_source при каждом приёме — без колонки приём из 1С падает.
-- Прежний бэкенд с миграцией работает (колонку не трогает).
-- Повторный запуск безопасен. Откат — docs/rollbacks/395_payroll_1c_payout_api_receipts_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_1c_payout_api_receipts (
  id               BIGSERIAL PRIMARY KEY,
  request_id       UUID NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  data_api_key_id  UUID REFERENCES data_api_keys(id) ON DELETE SET NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('payouts', 'cancel')),
  dry_run          BOOLEAN NOT NULL DEFAULT false,
  http_status      INTEGER NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  error_code       TEXT CHECK (error_code IS NULL OR (btrim(error_code) <> '' AND length(error_code) <= 100)),
  body_sha256      TEXT CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$'),
  idx              INTEGER CHECK (idx IS NULL OR idx >= 0),
  doc_guid         UUID,
  doc_number       TEXT CHECK (doc_number IS NULL OR length(doc_number) <= 50),
  doc_date         DATE,
  period_month     DATE CHECK (period_month IS NULL OR period_month = date_trunc('month', period_month)::date),
  organization_inn TEXT CHECK (organization_inn IS NULL OR length(organization_inn) <= 12),
  payment_method   TEXT CHECK (payment_method IS NULL OR length(payment_method) <= 100),
  version          BIGINT CHECK (version IS NULL OR version > 0),
  inactive_reason  TEXT CHECK (inactive_reason IS NULL OR inactive_reason IN ('deletion_mark', 'unposted')),
  total_1c         NUMERIC(12,2),
  lines_1c         INTEGER CHECK (lines_1c IS NULL OR lines_1c >= 0),
  lines_sum_1c     NUMERIC(12,2),
  result           TEXT NOT NULL CHECK (btrim(result) <> '' AND length(result) <= 50),
  message          TEXT CHECK (message IS NULL OR length(message) <= 2000)
);

CREATE INDEX IF NOT EXISTS payroll_1c_payout_api_receipts_guid_idx
  ON payroll_1c_payout_api_receipts (doc_guid, received_at DESC) WHERE doc_guid IS NOT NULL;
CREATE INDEX IF NOT EXISTS payroll_1c_payout_api_receipts_period_idx
  ON payroll_1c_payout_api_receipts (period_month, received_at DESC) WHERE period_month IS NOT NULL;
CREATE INDEX IF NOT EXISTS payroll_1c_payout_api_receipts_received_idx
  ON payroll_1c_payout_api_receipts (received_at DESC);

COMMENT ON TABLE payroll_1c_payout_api_receipts IS
  'Приём ведомостей 1С по API: что прислала 1С (реквизиты, версия, итог, строки) и что ответил ФОТ — по ведомости на '
  'каждый запрос, в том числе отклонённый и dry_run. Без ФИО и тела XML. Основа «Сверки с 1С».';
COMMENT ON COLUMN payroll_1c_payout_api_receipts.result IS
  'Ответ ФОТ по ведомости: действие (new, replace, restore, adopted, unchanged, stale, already_loaded, cancelled) или '
  'отказ (revision_conflict, duplicate_conflict, not_api_owned, version_required, rejected — пакет не принят из-за '
  'другой ведомости, busy, invalid — XML не разобран, error).';
COMMENT ON COLUMN payroll_1c_payout_api_receipts.lines_sum_1c IS 'Сумма строк ведомости, присланных 1С (у недействующей — NULL).';

REVOKE ALL ON TABLE public.payroll_1c_payout_api_receipts FROM PUBLIC;

ALTER TABLE payroll_1c_payout_api_states ADD COLUMN IF NOT EXISTS cancel_source TEXT;
UPDATE payroll_1c_payout_api_states SET cancel_source = '1c' WHERE state = 'cancelled' AND cancel_source IS NULL;
ALTER TABLE payroll_1c_payout_api_states DROP CONSTRAINT IF EXISTS payroll_1c_payout_api_states_cancel_source_check;
ALTER TABLE payroll_1c_payout_api_states ADD CONSTRAINT payroll_1c_payout_api_states_cancel_source_check
  CHECK (cancel_source IS NULL OR cancel_source IN ('1c', 'fot'));

COMMENT ON COLUMN payroll_1c_payout_api_states.cancel_source IS
  'Кто снял ведомость: 1c — отмена, пометка удаления или не проведена в 1С; fot — «Снять — нет в 1С» в «Сверке с 1С» '
  '(1С потом присылает её действующей той же версией — ведомость возвращается). Читается только у state = cancelled; '
  'NULL у снятой — снята 1С.';

COMMIT;
