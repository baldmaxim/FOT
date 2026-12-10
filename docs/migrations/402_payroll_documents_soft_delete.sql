-- 402: Доплаты и удержания — удалённые остаются для истории (решение пользователя 10.12.2026).
--
-- Зачем. 🗑 у разовой доплаты, разового и планового удержания стирал строку целиком: в реестре её не стало видно, а
-- след оставался только в аудите. Теперь удаление — пометка: строка остаётся в реестре зачёркнутой («Удалено дата ·
-- кто»), но для денег она то же, что отсутствующая — расчёт ФОТ, «Свод», «К выплате», листок, ЛК и «Остаток» для 1С
-- читают только строки с deleted_at IS NULL. Файлы удалённой доплаты и их объекты R2 сохраняются.
--
-- Плановая доплата (журнал 293/369) уже хранит снятые версии — схема её строк не меняется, добавлен только снимок
-- имени автора версии (created_by_name): после удаления учётки автор «снята» не теряется.
--
-- deleted_by — автор с NULL: ON DELETE SET NULL без DEFAULT (политика FK на пользователя, миграции 284/285);
-- deleted_by_name — снимок имени на момент удаления.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: новый бэкенд пишет и читает колонки. Прежний бэкенд колонок не знает и удаляет строки
-- целиком — с ним миграция безопасна, пока помеченных строк нет. ОТКАТ БЭКЕНДА на версию без deleted_at — только после
-- docs/rollbacks/402_payroll_documents_soft_delete_rollback.sql: иначе прежний бэкенд посчитает удалённые суммы.
-- Повторный запуск безопасен.

BEGIN;

-- Разовые и помесячные удержания (318).
ALTER TABLE staff_deductions
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deleted_by_name TEXT;
ALTER TABLE staff_deductions DROP CONSTRAINT IF EXISTS staff_deductions_deleted_ck;
ALTER TABLE staff_deductions ADD CONSTRAINT staff_deductions_deleted_ck CHECK (
  (deleted_at IS NULL AND deleted_by IS NULL AND deleted_by_name IS NULL)
  OR (deleted_at IS NOT NULL AND deleted_by_name IS NOT NULL));
CREATE INDEX IF NOT EXISTS staff_deductions_active_month
  ON staff_deductions (month, employee_id) WHERE deleted_at IS NULL;

-- Плановые удержания (357).
ALTER TABLE payroll_planned_deductions
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deleted_by_name TEXT;
ALTER TABLE payroll_planned_deductions DROP CONSTRAINT IF EXISTS payroll_planned_deductions_deleted_ck;
ALTER TABLE payroll_planned_deductions ADD CONSTRAINT payroll_planned_deductions_deleted_ck CHECK (
  (deleted_at IS NULL AND deleted_by IS NULL AND deleted_by_name IS NULL)
  OR (deleted_at IS NOT NULL AND deleted_by_name IS NOT NULL));
CREATE INDEX IF NOT EXISTS payroll_planned_deductions_active_employee
  ON payroll_planned_deductions (employee_id) WHERE deleted_at IS NULL;

-- Разовые доплаты (315).
ALTER TABLE payroll_one_time_supplements
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deleted_by_name TEXT;
ALTER TABLE payroll_one_time_supplements DROP CONSTRAINT IF EXISTS payroll_one_time_supplements_deleted_ck;
ALTER TABLE payroll_one_time_supplements ADD CONSTRAINT payroll_one_time_supplements_deleted_ck CHECK (
  (deleted_at IS NULL AND deleted_by IS NULL AND deleted_by_name IS NULL)
  OR (deleted_at IS NOT NULL AND deleted_by_name IS NOT NULL));
CREATE INDEX IF NOT EXISTS payroll_one_time_supplements_active_month
  ON payroll_one_time_supplements (month, employee_id) WHERE deleted_at IS NULL;

-- Плановые доплаты (293/369): снимок имени автора версии — у «снята» это тот, кто удалил.
ALTER TABLE payroll_planned_supplements
  ADD COLUMN IF NOT EXISTS created_by_name TEXT;

COMMENT ON COLUMN staff_deductions.deleted_at IS
  'Удалено (миграция 402): строка остаётся для истории, в расчёты не входит. NULL — действует.';
COMMENT ON COLUMN payroll_planned_deductions.deleted_at IS
  'Удалено (миграция 402): строка остаётся для истории, в расчёты не входит. NULL — действует.';
COMMENT ON COLUMN payroll_one_time_supplements.deleted_at IS
  'Удалено (миграция 402): строка и её файлы остаются для истории, в расчёты не входит. NULL — действует.';
COMMENT ON COLUMN payroll_planned_supplements.created_by_name IS
  'Имя автора версии на момент записи (миграция 402); у строки «снята» — кто удалил. NULL — версии до 402.';

COMMIT;
