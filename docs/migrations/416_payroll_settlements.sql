-- 416: перерасчёты прошлых месяцев и сальдо взаиморасчётов, этап 1 (план 15.12.2026, решения пользователя 10.12 и 15.12).
--
-- Месяц «сотрудник × месяц» закрепляется: расчёт ФОТ на момент закрепления хранится редакцией 1 и больше не меняется.
-- Правка задним числом (оклад, табель, доплаты, ведомость 1С) не переписывает закреплённый месяц, а попадает в
-- «Перерасчёты → Ожидают»; бухгалтер проводит разницу — новой редакцией и движением в открытом месяце. Сальдо — сумма
-- движений регистра, зарегистрированных до месяца; прошлое не переписывается.
--
--   payroll_settlement_access     — кому можно закреплять, проводить и зачитывать (ключ; после выкатки пусто).
--   payroll_settlement_operations — действие с operation_id: повтор отвечает тем же, другой состав — 409.
--   payroll_calc_versions         — редакции расчёта месяца (неизменяемые).
--   payroll_settlement_movements  — регистр движений (неизменяемый; отмена — обратное движение).
--   payroll_settlement_positions  — позиция месяца: месяц выплаты долга, перенос минуса (изменяемая, история в аудите).
--   payroll_recalc_checks         — что изменилось после закрепления (кэш проверки, «ожидает»).
--
-- Суммы — «на руки» без НДФЛ, как «Сумма» «Расчётов»; NUMERIC(12,2). Регистр — с ноября 2026 (сальдо на 01.11 = 0);
-- backfill (перенос 17 записей блока «Пересчёт», миграция 348) — и за прошлые месяцы, но его движения закрывают
-- собственное расхождение месяца нулём.
--
-- Автор — nullable ON DELETE SET NULL без DEFAULT (политика 284/285); ключ доступа — владение, CASCADE
-- (scripts/audit-user-fk.ts). Сотрудник — RESTRICT: финансовую историю молча не удаляем.
--
-- Неизменяемость: триггер разрешает у редакций и движений только UPDATE, обнуляющий автора (FK SET NULL при удалении
-- учётки); любые другие UPDATE и DELETE — ошибка.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен. Откат — docs/rollbacks/416_payroll_settlements_rollback.sql.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_settlement_access (
  user_id    UUID PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE payroll_settlement_access IS
  'Взаиморасчёты «Зарплаты»: кому можно закреплять месяц, проводить перерасчёты, зачитывать и переносить (плюс к правке «Ведомостей 1С»). После выкатки пусто — ключ выключен. Миграция 416.';

CREATE TABLE IF NOT EXISTS payroll_settlement_operations (
  operation_id UUID PRIMARY KEY,
  kind         TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by   UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT payroll_settlement_operation_kind CHECK (kind IN (
    'fix', 'recalc_post', 'recalc_ack', 'recalc_dismiss', 'allocate', 'reassign', 'carry', 'reverse', 'backfill', 'check'
  )),
  CONSTRAINT payroll_settlement_operation_hash CHECK (request_hash ~ '^[0-9a-f]{64}$')
);

COMMENT ON TABLE payroll_settlement_operations IS
  'Действия взаиморасчётов (operation_id на нажатие): повтор с тем же содержимым возвращает result, с другим — 409. Миграция 416.';

CREATE TABLE IF NOT EXISTS payroll_calc_versions (
  id              BIGSERIAL PRIMARY KEY,
  employee_id     INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  month           DATE NOT NULL,
  revision        INTEGER NOT NULL,
  kind            TEXT NOT NULL,
  organization    TEXT NOT NULL,
  net             NUMERIC(12,2) NOT NULL,
  result_hash     TEXT NOT NULL,
  payload         JSONB NOT NULL,
  reasons         JSONB NOT NULL DEFAULT '[]'::jsonb,
  label           TEXT NULL,
  source_ref      INTEGER NULL,
  operation_id    UUID NOT NULL REFERENCES payroll_settlement_operations(operation_id),
  item_key        TEXT NOT NULL,
  created_by      UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_by_name TEXT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT payroll_calc_version_month CHECK (EXTRACT(DAY FROM month) = 1),
  CONSTRAINT payroll_calc_version_kind CHECK (kind IN ('fixed', 'recalc', 'backfill')),
  -- Закрепление — с ноября 2026; перерасчёты — и по месяцам восстановленной базы (backfill 348, август–октябрь).
  CONSTRAINT payroll_calc_version_since CHECK (kind <> 'fixed' OR month >= DATE '2026-11-01'),
  CONSTRAINT payroll_calc_version_revision CHECK (revision >= 1 AND (revision = 1) = (kind IN ('fixed', 'backfill'))),
  CONSTRAINT payroll_calc_version_organization CHECK (organization IN ('su10', 'sm')),
  CONSTRAINT payroll_calc_version_hash CHECK (result_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payroll_calc_version_unique UNIQUE (employee_id, month, revision),
  CONSTRAINT payroll_calc_version_operation UNIQUE (operation_id, item_key)
);

COMMENT ON TABLE payroll_calc_versions IS
  'Редакции расчёта ФОТ «сотрудник × месяц»: 1 — закрепление (fixed) или восстановленная база 348 (backfill), дальше — проведённые перерасчёты. Неизменяемые. Миграция 416.';
COMMENT ON COLUMN payroll_calc_versions.net IS '«Сумма» редакции: начислено − удержано «Справочника», на руки.';
COMMENT ON COLUMN payroll_calc_versions.payload IS 'Расчёт месяца (как у листка, с «Часами по дням») на момент редакции: «Расчёты» и листок закреплённого месяца строятся из него.';
COMMENT ON COLUMN payroll_calc_versions.result_hash IS 'sha256 расчёта и выплат на момент редакции: проверка «изменилось ли» без сравнения JSON.';

CREATE TABLE IF NOT EXISTS payroll_settlement_movements (
  id               BIGSERIAL PRIMARY KEY,
  employee_id      INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  organization     TEXT NOT NULL,
  ref_month        DATE NOT NULL,
  registered_month DATE NOT NULL,
  kind             TEXT NOT NULL,
  amount           NUMERIC(12,2) NOT NULL,
  version_id       BIGINT NULL REFERENCES payroll_calc_versions(id),
  reverses_id      BIGINT NULL UNIQUE REFERENCES payroll_settlement_movements(id),
  details          JSONB NOT NULL DEFAULT '{}'::jsonb,
  operation_id     UUID NOT NULL REFERENCES payroll_settlement_operations(operation_id),
  item_key         TEXT NOT NULL,
  created_by       UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_by_name  TEXT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT payroll_settlement_movement_months CHECK (
    EXTRACT(DAY FROM ref_month) = 1 AND EXTRACT(DAY FROM registered_month) = 1 AND registered_month >= ref_month
  ),
  CONSTRAINT payroll_settlement_movement_kind CHECK (kind IN (
    'accrual', 'payout', 'recalc', 'payout_change', 'allocation', 'fix_difference', 'offset', 'reversal'
  )),
  CONSTRAINT payroll_settlement_movement_amount CHECK (amount <> 0),
  CONSTRAINT payroll_settlement_movement_reversal CHECK ((kind = 'reversal') = (reverses_id IS NOT NULL)),
  CONSTRAINT payroll_settlement_movement_organization CHECK (organization IN ('su10', 'sm')),
  CONSTRAINT payroll_settlement_movement_operation UNIQUE (operation_id, item_key)
);

CREATE INDEX IF NOT EXISTS payroll_settlement_movements_position_idx
  ON payroll_settlement_movements (employee_id, ref_month);
CREATE INDEX IF NOT EXISTS payroll_settlement_movements_registered_idx
  ON payroll_settlement_movements (employee_id, registered_month);
CREATE INDEX IF NOT EXISTS payroll_settlement_movements_registered_month_idx
  ON payroll_settlement_movements (registered_month);

COMMENT ON TABLE payroll_settlement_movements IS
  'Регистр взаиморасчётов: позиция месяца ref_month = Σ его движений, сальдо на начало месяца P = Σ движений с registered_month < P. Неизменяемый; отмена — движение reversal. Миграция 416.';

CREATE TABLE IF NOT EXISTS payroll_settlement_positions (
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  ref_month     DATE NOT NULL,
  organization  TEXT NOT NULL,
  payable_month DATE NULL,
  carry         NUMERIC(12,2) NOT NULL DEFAULT 0,
  carry_reason  TEXT NULL,
  fixed_remainder NUMERIC(12,2) NULL,
  fixed_at      TIMESTAMPTZ NULL,
  fixed_by      UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,

  PRIMARY KEY (employee_id, ref_month),
  CONSTRAINT payroll_settlement_position_months CHECK (
    EXTRACT(DAY FROM ref_month) = 1 AND (payable_month IS NULL OR (EXTRACT(DAY FROM payable_month) = 1 AND payable_month > ref_month))
  ),
  CONSTRAINT payroll_settlement_position_carry CHECK (carry >= 0 AND (carry = 0 OR payable_month IS NOT NULL)),
  CONSTRAINT payroll_settlement_position_organization CHECK (organization IN ('su10', 'sm'))
);

CREATE INDEX IF NOT EXISTS payroll_settlement_positions_payable_idx
  ON payroll_settlement_positions (payable_month) WHERE payable_month IS NOT NULL;

COMMENT ON TABLE payroll_settlement_positions IS
  'Позиция «сотрудник × месяц»: в какой месяц платить долг (payable_month), сколько минуса переносится (carry, до 0 следующего остатка). Сумма позиции — в регистре. Миграция 416.';
COMMENT ON COLUMN payroll_settlement_positions.fixed_remainder IS '«Остаток к выплате» месяца на момент закрепления (с долгами и переносом): серым на экране закреплённого месяца, в «Итого» не входит.';
COMMENT ON COLUMN payroll_settlement_positions.carry IS 'Перенос минуса (решение 15.12): уменьшает «Остаток» месяца payable_month, но не ниже 0; не поглощённое переходит дальше.';

CREATE TABLE IF NOT EXISTS payroll_recalc_checks (
  employee_id      INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month            DATE NOT NULL,
  kind             TEXT NOT NULL,
  organization     TEXT NOT NULL,
  base_revision    INTEGER NOT NULL,
  base_amount      NUMERIC(12,2) NOT NULL,
  live_amount      NUMERIC(12,2) NOT NULL,
  delta            NUMERIC(12,2) NOT NULL,
  live_hash        TEXT NOT NULL,
  live_payload     JSONB NOT NULL,
  reasons          JSONB NOT NULL DEFAULT '[]'::jsonb,
  state            TEXT NOT NULL DEFAULT 'pending',
  dismissed_reason TEXT NULL,
  dismissed_by     UUID NULL REFERENCES user_profiles(id) ON DELETE SET NULL,
  dismissed_at     TIMESTAMPTZ NULL,
  checked_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (employee_id, month, kind),
  CONSTRAINT payroll_recalc_check_kind CHECK (kind IN ('recalc', 'payout_change')),
  CONSTRAINT payroll_recalc_check_state CHECK (state IN ('pending', 'dismissed')),
  CONSTRAINT payroll_recalc_check_delta CHECK (delta <> 0),
  CONSTRAINT payroll_recalc_check_hash CHECK (live_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS payroll_recalc_checks_pending_idx ON payroll_recalc_checks (state, month);

COMMENT ON TABLE payroll_recalc_checks IS
  'Различия закреплённого месяца с живым расчётом (recalc) или с выплатами 1С (payout_change): «Перерасчёты → Ожидают». Ничего не проводит само. Миграция 416.';

CREATE OR REPLACE FUNCTION payroll_settlement_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.created_by IS NOT NULL AND NEW.created_by IS NULL
     AND (to_jsonb(NEW) - 'created_by') = (to_jsonb(OLD) - 'created_by') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Таблица % только дополняется: правка и удаление запрещены (миграция 416)', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS payroll_calc_versions_immutable ON payroll_calc_versions;
CREATE TRIGGER payroll_calc_versions_immutable
  BEFORE UPDATE OR DELETE ON payroll_calc_versions
  FOR EACH ROW EXECUTE FUNCTION payroll_settlement_immutable();

DROP TRIGGER IF EXISTS payroll_settlement_movements_immutable ON payroll_settlement_movements;
CREATE TRIGGER payroll_settlement_movements_immutable
  BEFORE UPDATE OR DELETE ON payroll_settlement_movements
  FOR EACH ROW EXECUTE FUNCTION payroll_settlement_immutable();

REVOKE ALL ON TABLE public.payroll_settlement_access FROM PUBLIC;
REVOKE ALL ON TABLE public.payroll_settlement_operations FROM PUBLIC;
REVOKE ALL ON TABLE public.payroll_calc_versions FROM PUBLIC;
REVOKE ALL ON TABLE public.payroll_settlement_movements FROM PUBLIC;
REVOKE ALL ON TABLE public.payroll_settlement_positions FROM PUBLIC;
REVOKE ALL ON TABLE public.payroll_recalc_checks FROM PUBLIC;

COMMIT;
