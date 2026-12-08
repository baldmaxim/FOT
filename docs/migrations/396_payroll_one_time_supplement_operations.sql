-- 396: разовая доплата сразу нескольким сотрудникам («Справочник» → «Доплата» → «Разовая доплата») — без дублей.
--
-- Окно сохраняет всех выбранных одним запросом с operation_id (uuid на одно открытие окна). Строка операции пишется
-- в той же транзакции, что и доплаты: повтор запроса после обрыва связи или двойной клик находит её и возвращает уже
-- сохранённое, а не добавляет доплаты второй раз. request_hash — отпечаток содержимого (сотрудники и суммы, месяц,
-- основание, комментарий, файлы): тот же operation_id с другим содержимым бэкенд отклоняет (409).
--
-- Автора не храним (без FK на пользователя, как у самих доплат в 315): он — в аудите каждой доплаты.
-- Операции не удаляются: удалённая потом доплата не «оживёт» от повтора старого запроса.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА (новый бэкенд пишет operation_id). Прежний бэкенд колонку не читает и пишет NULL.
-- Повторный запуск безопасен.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_one_time_supplement_operations (
  operation_id   UUID PRIMARY KEY,
  request_hash   TEXT NOT NULL,
  employee_count INTEGER NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT payroll_one_time_supplement_operation_hash CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payroll_one_time_supplement_operation_count CHECK (employee_count BETWEEN 1 AND 100)
);

COMMENT ON TABLE payroll_one_time_supplement_operations IS
  'Сохранения окна «Разовая доплата» (operation_id на открытие окна): повтор запроса не добавляет доплаты второй раз. См. миграцию 396.';

REVOKE ALL ON TABLE public.payroll_one_time_supplement_operations FROM PUBLIC;

ALTER TABLE payroll_one_time_supplements
  ADD COLUMN IF NOT EXISTS operation_id UUID REFERENCES payroll_one_time_supplement_operations(operation_id);

-- Один сотрудник — одна доплата операции (повтор id в запросе отклоняет и бэкенд); индекс — и для чтения операции.
CREATE UNIQUE INDEX IF NOT EXISTS payroll_one_time_supplements_operation_employee
  ON payroll_one_time_supplements (operation_id, employee_id)
  WHERE operation_id IS NOT NULL;

COMMENT ON COLUMN payroll_one_time_supplements.operation_id IS
  'Сохранение окна «Разовая доплата», которым добавлена доплата (миграция 396); NULL — добавлена до 396 или прежним клиентом.';

COMMIT;
