-- 423: Зарплата — удержания из 1С по одному сотруднику (дополняет 413).
--
-- Зачем. 413 принимает удержания только снимком «организация × месяц»: каждая отправка заменяет все строки пары. 1С
-- может присылать и по сотруднику — решение пользователя 17.12.2026: POST /api/public/v1/payroll/deductions/employee
-- присылает все строки одного сотрудника за организацию × месяц и заменяет только их.
--
-- Ключевые решения:
--   * payroll_1c_deduction_person_versions — версия последнего сообщения по сотруднику в снимке пары: сотрудник ФОТ, если
--     найден, и как его прислала 1С (ID_FOT, код физлица) — по любому из признаков сообщение находит «свои» строки, и
--     смена ID_FOT ↔ код физлица не удваивает их.
--   * Одна нумерация версий у снимка месяца и сообщений по сотрудникам. Версия сотрудника = max(версия снимка, его
--     сообщение); меньшая — stale. Полный снимок версии V не трогает строки сотрудников с сообщением новее V, версии
--     ≤ V удаляет. Сообщение по сотруднику до снимка месяца — 409 snapshot_required: месяц оно не подключает.
--   * Журнал: действие 'employee', строки «до» — только этого сотрудника.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен. Прежний бэкенд с миграцией работает (таблица не читается,
-- CHECK журнала только расширен).
--
-- ОТКАТ БЭКЕНДА: DELETE FROM payroll_1c_deduction_person_versions; — прежний бэкенд версии сотрудников не знает, после
-- возврата новой версии старые записи не должны защищать строки от снимка.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_1c_deduction_person_versions (
  id               BIGSERIAL PRIMARY KEY,
  snapshot_id      BIGINT NOT NULL REFERENCES payroll_1c_deduction_snapshots(id) ON DELETE CASCADE,
  employee_id      INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  id_fot_1c        INTEGER,
  person_id_all    UUID,
  version          BIGINT NOT NULL CHECK (version > 0),
  content_hash     TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  rows_count       INTEGER NOT NULL CHECK (rows_count >= 0),
  total            NUMERIC(14,2) NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  data_api_key_id  UUID REFERENCES data_api_keys(id) ON DELETE SET NULL,
  -- 1С присылает сотрудника с ID_FOT или кодом физлица: признак остаётся и после удаления сотрудника ФОТ.
  CONSTRAINT payroll_1c_deduction_person_versions_identity CHECK (id_fot_1c IS NOT NULL OR person_id_all IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS payroll_1c_deduction_person_versions_snapshot_idx
  ON payroll_1c_deduction_person_versions (snapshot_id);

COMMENT ON TABLE payroll_1c_deduction_person_versions IS
  'Удержания 1С по одному сотруднику (423): версия последнего сообщения по сотруднику в снимке организация × месяц.';

ALTER TABLE payroll_1c_deduction_journal DROP CONSTRAINT IF EXISTS payroll_1c_deduction_journal_action_check;
ALTER TABLE payroll_1c_deduction_journal ADD CONSTRAINT payroll_1c_deduction_journal_action_check
  CHECK (action IN ('new', 'replaced', 'employee'));
ALTER TABLE payroll_1c_deduction_journal ADD COLUMN IF NOT EXISTS employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL;
ALTER TABLE payroll_1c_deduction_journal ADD COLUMN IF NOT EXISTS id_fot_1c INTEGER;
ALTER TABLE payroll_1c_deduction_journal ADD COLUMN IF NOT EXISTS person_id_all UUID;
COMMENT ON COLUMN payroll_1c_deduction_journal.employee_id IS
  'Действие employee (423): сотрудник ФОТ сообщения; id_fot_1c / person_id_all — как его прислала 1С.';

COMMIT;
