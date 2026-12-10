-- 405: разовое и плановое удержание, плановая доплата — сразу нескольким сотрудникам (решение пользователя 10.12.2026).
--
-- Окна добавления «Удержание», «Плановое удержание» (кадры и «Зарплата») и «Плановая доплата» сохраняют всех
-- выбранных одним запросом с operation_id (uuid на одно открытие окна), как «Разовая доплата» в 396. Строка операции
-- пишется в той же транзакции, что и документы: повтор запроса после обрыва связи или двойной клик находит её и
-- отвечает «уже сохранено», а не добавляет документы второй раз. request_hash — отпечаток содержимого (сотрудники и
-- суммы, поля, файлы): тот же operation_id с другим содержимым бэкенд отклоняет (409). doc — какой документ записан:
-- operation_id другого окна — тоже 409.
--
-- Документы пакета — обычные строки сотрудников (расчёты читают их как прежде); operation_id только связывает их с
-- операцией. Правка плановой доплаты пишет новую строку журнала 369 без operation_id — индекс (операция × сотрудник)
-- она не задевает. Операции не удаляются: удалённый потом документ не «оживёт» от повтора старого запроса.
--
-- Автора не храним (без FK на пользователя, как в 396): он — в аудите каждого документа.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА этапа 3 (новый бэкенд пишет operation_id). Прежний бэкенд колонки не читает и пишет NULL.
-- Повторный запуск безопасен. Откат — docs/rollbacks/405_payroll_document_operations_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_document_operations (
  operation_id   UUID PRIMARY KEY,
  doc            TEXT NOT NULL,
  request_hash   TEXT NOT NULL,
  employee_count INTEGER NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT payroll_document_operation_doc
    CHECK (doc IN ('one_time_deduction', 'planned_deduction', 'planned_supplement')),
  CONSTRAINT payroll_document_operation_hash CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payroll_document_operation_count CHECK (employee_count BETWEEN 1 AND 100)
);

COMMENT ON TABLE payroll_document_operations IS
  'Сохранения окон «Удержание», «Плановое удержание», «Плановая доплата» (operation_id на открытие окна): повтор запроса не добавляет документы второй раз. См. миграцию 405.';

REVOKE ALL ON TABLE public.payroll_document_operations FROM PUBLIC;

ALTER TABLE staff_deductions
  ADD COLUMN IF NOT EXISTS operation_id UUID REFERENCES payroll_document_operations(operation_id);
ALTER TABLE payroll_planned_deductions
  ADD COLUMN IF NOT EXISTS operation_id UUID REFERENCES payroll_document_operations(operation_id);
ALTER TABLE payroll_planned_supplements
  ADD COLUMN IF NOT EXISTS operation_id UUID REFERENCES payroll_document_operations(operation_id);

-- Один сотрудник — один документ операции (повтор id в запросе отклоняет и бэкенд).
CREATE UNIQUE INDEX IF NOT EXISTS staff_deductions_operation_employee
  ON staff_deductions (operation_id, employee_id)
  WHERE operation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payroll_planned_deductions_operation_employee
  ON payroll_planned_deductions (operation_id, employee_id)
  WHERE operation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payroll_planned_supplements_operation_employee
  ON payroll_planned_supplements (operation_id, employee_id)
  WHERE operation_id IS NOT NULL;

COMMENT ON COLUMN staff_deductions.operation_id IS
  'Сохранение окна «Удержание», которым добавлено удержание (миграция 405); NULL — по одному или до 405.';
COMMENT ON COLUMN payroll_planned_deductions.operation_id IS
  'Сохранение окна «Плановое удержание», которым добавлено удержание (миграция 405); NULL — по одному или до 405.';
COMMENT ON COLUMN payroll_planned_supplements.operation_id IS
  'Сохранение окна «Плановая доплата», которым добавлена доплата (миграция 405); правка (новая строка журнала 369) — NULL.';

COMMIT;
