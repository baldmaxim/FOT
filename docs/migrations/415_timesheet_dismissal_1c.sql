-- 415: табели уволенных для 1С по API (режим «Уволенные» в «Табель», решение пользователя 15.12.2026).
--
-- Зачем. С 01.09.2026 уволенный в месяце не попадает ни в один табель отдела этого месяца и в версии, которые 1С
-- забирает по /timesheets. Кадры выгружали его дни файлом «Единый 1С» и загружали в 1С вручную. Теперь кадры отмечают
-- уволенных и жмут «Отправить в 1С»: ФОТ фиксирует табель уволенного редакцией, 1С забирает её по
-- GET /api/public/v1/dismissal-timesheets и подтверждает (ACK).
--
-- Устройство:
--   * timesheet_dismissal_1c_units — единица обмена «сотрудник × месяц»; её id — dismissal_id для 1С (как approval_id).
--   * timesheet_dismissal_1c_versions — редакции. Последняя редакция владеет своими днями: табели отделов их не берут
--     (buildTimesheetPayload), поэтому каждый день сотрудника уходит в 1С ровно один раз. Новая редакция — только по
--     кнопке кадров (повторная отправка); совпали content_hash и objects_hash — редакция не создаётся.
--     depends_on — какие подачи отделов при этой отправке остались без сотрудника (approval_id, revision до и после);
--     previous_file_export — сотрудник уже уходил в 1С файлом «Единый 1С» вкладки «Уволенные» (журнал 308/387).
--     first_fetched_at / last_fetched_at — когда 1С скачала тело этой редакции (шаг «1С скачала» на портале).
--   * timesheet_dismissal_1c_exports — подтверждения 1С (одно на редакцию, как timesheet_1c_exports).
--   * data_api_keys.allow_dismissal_timesheets — право ключа читать и подтверждать табели уволенных. ВЫКЛЮЧЕНО у всех:
--     включается после сквозного прогона в тестовой базе 1С. Пока права нет ни у одного ключа, кнопка «Отправить в 1С»
--     на портале неактивна.
--
-- FK на пользователя (политика 284/285): created_by — авторство в колонке с NULL → ON DELETE SET NULL без DEFAULT.
-- Проверка — npm run audit:user-fk.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен. Прежний бэкенд с миграцией работает: таблиц он не знает.
-- Откат — docs/rollbacks/415_timesheet_dismissal_1c_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS timesheet_dismissal_1c_units (
  id BIGSERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month DATE NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  -- Код организации 1С по отделам месяца: su10 | sm; NULL — не определилась.
  organization TEXT NULL CHECK (organization IS NULL OR organization IN ('su10', 'sm')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, month)
);

CREATE INDEX IF NOT EXISTS timesheet_dismissal_1c_units_month_idx ON timesheet_dismissal_1c_units (month, id);

CREATE TABLE IF NOT EXISTS timesheet_dismissal_1c_versions (
  id BIGSERIAL PRIMARY KEY,
  unit_id BIGINT NOT NULL REFERENCES timesheet_dismissal_1c_units(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  dismissal_date DATE NOT NULL,
  dismissal_active BOOLEAN NOT NULL,
  date_from DATE NOT NULL,
  date_to DATE NOT NULL,
  -- Даты дней, которыми владеет редакция (ключи payload.employees[0].days) — для отсечки в табелях отделов.
  owned_dates DATE[] NOT NULL DEFAULT '{}',
  payload JSONB NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{32}$'),
  objects_payload JSONB NOT NULL,
  objects_hash TEXT NOT NULL,
  total_hours NUMERIC(10,2) NOT NULL,
  depends_on JSONB NOT NULL DEFAULT '[]'::jsonb,
  previous_file_export JSONB NULL,
  created_by UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  first_fetched_at TIMESTAMPTZ NULL,
  last_fetched_at TIMESTAMPTZ NULL,
  UNIQUE (unit_id, revision),
  CHECK (date_from <= date_to)
);

CREATE INDEX IF NOT EXISTS timesheet_dismissal_1c_versions_unit_idx
  ON timesheet_dismissal_1c_versions (unit_id, revision DESC);

CREATE TABLE IF NOT EXISTS timesheet_dismissal_1c_exports (
  version_id BIGINT PRIMARY KEY REFERENCES timesheet_dismissal_1c_versions(id) ON DELETE CASCADE,
  key_id UUID NULL REFERENCES data_api_keys(id) ON DELETE SET NULL,
  document_ref TEXT NULL CHECK (document_ref IS NULL OR length(document_ref) BETWEEN 1 AND 200),
  acked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_dismissal_timesheets BOOLEAN NOT NULL DEFAULT false;

COMMENT ON TABLE timesheet_dismissal_1c_units IS
  'Табель уволенного для 1С: сотрудник × месяц; id — dismissal_id в GET /api/public/v1/dismissal-timesheets.';
COMMENT ON TABLE timesheet_dismissal_1c_versions IS
  'Редакции табеля уволенного. Последняя владеет днями owned_dates — табели отделов их не берут.';
COMMENT ON COLUMN timesheet_dismissal_1c_versions.depends_on IS
  'Подачи отделов, из последних редакций которых при этой отправке убран сотрудник: [{approval_id, revision_before, revision_after}].';
COMMENT ON TABLE timesheet_dismissal_1c_exports IS 'Подтверждения 1С приёма редакции табеля уволенного (POST …/ack).';
COMMENT ON COLUMN data_api_keys.allow_dismissal_timesheets IS
  'Право читать и подтверждать табели уволенных (GET/POST /dismissal-timesheets, миграция 415).';

COMMIT;
