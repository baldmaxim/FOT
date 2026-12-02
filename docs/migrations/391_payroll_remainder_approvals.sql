-- 391: отметка «К выплате» на «Расчётах» — решение пользователя 02.12.2026. 1С получает положительный «Остаток к выплате»
-- (GET /api/public/v1/payroll/remainder) только по сотрудникам, которых бухгалтер проверил на экране и отправил «К
-- выплате»; без отметки или если остаток с тех пор изменился (net или paid другие) — remainder null, причина not_approved.
--
-- Строка — сотрудник × месяц начисления: что было на экране при отправке (amount = net − paid, всё до копейки).
-- Повторная отправка перезаписывает строку, «Снять с выплаты» — удаляет. Автор — nullable SET NULL без DEFAULT
-- (политика FK на пользователя, миграции 284/285).
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: без таблицы метод для 1С отвечает 503. Повторный запуск безопасен.
-- Откат — docs/rollbacks/391_payroll_remainder_approvals_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_remainder_approvals (
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month DATE NOT NULL CHECK (EXTRACT(DAY FROM month) = 1),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  net NUMERIC(12,2) NOT NULL,
  paid NUMERIC(12,2) NOT NULL,
  approved_by UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, month),
  CHECK (amount = net - paid)
);

CREATE INDEX IF NOT EXISTS payroll_remainder_approvals_month_idx ON payroll_remainder_approvals (month);

COMMENT ON TABLE payroll_remainder_approvals IS
  '«К выплате» на «Расчётах»: 1С платит положительный остаток месяца, только пока net и paid совпадают с отмеченными.';
COMMENT ON COLUMN payroll_remainder_approvals.amount IS 'Остаток к выплате на экране при отправке: net − paid.';
COMMENT ON COLUMN payroll_remainder_approvals.net IS '«Сумма» ФОТ месяца при отправке.';
COMMENT ON COLUMN payroll_remainder_approvals.paid IS 'Все ведомости 1С месяца начисления при отправке.';

COMMIT;
