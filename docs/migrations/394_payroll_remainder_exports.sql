-- 394: подтверждение 1С «Остаток к выплате» взят в ведомость «Премии» (решение пользователя 03.12.2026).
-- POST /api/public/v1/payroll/remainder/ack: 1С записала ведомость «Премии» (ГУИД назначен), ещё не провела, и
-- сообщает, какие остатки в неё взяла. ФОТ пересчитывает и принимает строку, только если остаток и его суммы (content_hash)
-- те же, что сейчас. По подтверждению метод для 1С отдаёт export_state: exported — взят, ведомость ещё не пришла;
-- paid — ведомость пришла, остаток 0,00; changed — после подтверждения в ФОТ что-то изменилось.
--
-- Строка — сотрудник × месяц × ведомость 1С (doc_guid). Повторное подтверждение той же ведомости с новой суммой
-- перезаписывает строку. Ссылок на пользователя нет (политика FK 284/285 не затронута).
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: без таблицы метод для 1С отвечает 503. Повторный запуск безопасен.
-- Откат — docs/rollbacks/394_payroll_remainder_exports_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_remainder_exports (
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month DATE NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  doc_guid UUID NOT NULL,
  document_ref TEXT NULL CHECK (document_ref IS NULL OR length(document_ref) BETWEEN 1 AND 100),
  remainder NUMERIC(12,2) NOT NULL CHECK (remainder > 0),
  net NUMERIC(12,2) NOT NULL,
  paid NUMERIC(12,2) NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  data_api_key_id UUID NULL REFERENCES data_api_keys(id) ON DELETE SET NULL,
  acked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, month, doc_guid),
  CHECK (remainder = net - paid)
);

CREATE INDEX IF NOT EXISTS payroll_remainder_exports_month_idx ON payroll_remainder_exports (month, employee_id, acked_at DESC);

COMMENT ON TABLE payroll_remainder_exports IS
  'Подтверждения 1С: «Остаток к выплате» сотрудника за месяц взят в ведомость «Премии» doc_guid (POST /payroll/remainder/ack).';
COMMENT ON COLUMN payroll_remainder_exports.remainder IS 'Взятый остаток: net − paid на момент подтверждения.';
COMMENT ON COLUMN payroll_remainder_exports.content_hash IS 'Хеш строки остатка, который 1С прочитала и ФОТ сверил при подтверждении.';
COMMENT ON COLUMN payroll_remainder_exports.document_ref IS 'Номер ведомости в 1С — для показа на «Расчётах».';

COMMIT;
