-- 411: Зарплата — реестры прямых выплат ФСС: приём из 1С по API, справочник «Реестры ФСС», галочка «Отражать в ЗП».
--
-- Зачем. С 356 реестр «Прямые выплаты ФСС» грузился разовым SQL и был только справочным столбцом «Выплаты ФСС (1С)».
-- Решения пользователя 11.12.2026:
--   * реестры приходят из 1С по API (POST /api/public/v1/payroll/fss, право ключа allow_payroll_fss_import);
--   * в ФОТ — справочник реестров как в ЗУП УПР: строки правятся, копируются, копии удаляются;
--   * по умолчанию ФСС зарплату не уменьшает; строка с галочкой «Отражать в ЗП» вычитается из «Остатка к выплате»
--     месяца отражения («Сумма» не меняется). Галочка — решение бухгалтера, не подтверждение перечисления СФР.
--
-- Ключевые решения:
--   * payroll_fss_registries — шапка реестра (ГУИД 1С, номер, дата, период, организация, версия 1С, состояние). Реестр,
--     отменённый в 1С до приёма, — «надгробие» (шапка без строк с версией): опоздавшая старая версия его не оживит.
--   * payroll_fss_payments (356) — строки: из 1С (line_kind = '1c') и копии (line_kind = 'copy', root_line_id — строка
--     1С; удалена строка 1С — копия «осиротела», root_line_id = NULL). source_* — значения 1С, неизменны; рабочие
--     amount_gross / ndfl / amount / даты / дни — правятся в ФОТ.
--   * Галочка (reflect_in_salary) и месяц отражения (reflect_month, по умолчанию — период реестра). CHECK «галочка
--     требует сотрудника» нет намеренно: employee_id ON DELETE SET NULL (356) не должен мешать удалить карточку —
--     фрагмент «ФСС в ЗП» сам берёт только строки с сотрудником.
--   * Никакая новая версия из 1С не включает и не увеличивает вычет сама: изменившаяся строка теряет галочки (с
--     копиями), отмена реестра снимает все галочки (правила — payroll-fss.rules.ts).
--   * payroll_fss_journal — приём API и правки: снимки «до», предупреждения, operation_id (повтор копии).
--   * «К выплате» (391) и подтверждения 1С (394) хранят ФСС отдельно от выплат: fss.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен. Галочек после миграции нет ни у кого; право ключа выключено.

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_fss_registries (
  id                BIGSERIAL PRIMARY KEY,
  registry_guid     UUID NOT NULL UNIQUE,
  registry_number   TEXT NOT NULL CHECK (btrim(registry_number) <> '' AND length(registry_number) <= 50),
  registry_date     DATE NOT NULL,
  period_month      DATE NOT NULL CHECK (period_month = date_trunc('month', period_month)::date),
  organization_inn  TEXT NOT NULL CHECK (organization_inn ~ '^[0-9]{10}$'),
  comment           TEXT CHECK (comment IS NULL OR length(comment) <= 1000),
  origin            TEXT NOT NULL CHECK (origin IN ('file', 'api')),
  -- «Док_Версия» 1С последнего принятого состояния; у реестра из файла — NULL.
  version           BIGINT CHECK (version IS NULL OR version > 0),
  -- Хеш содержимого из 1С (шапка, строки, ID_FOT): та же версия с другим хешем — конфликт.
  api_hash          TEXT CHECK (api_hash IS NULL OR api_hash ~ '^[0-9a-f]{64}$'),
  state             TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'cancelled')),
  inactive_reason   TEXT CHECK (inactive_reason IS NULL OR inactive_reason IN ('deletion_mark', 'unposted')),
  -- Счётчик записей ФОТ: любая правка или приём +1; правка с другой ревизией — 409.
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payroll_fss_registries_number_unique UNIQUE (organization_inn, registry_number, registry_date),
  CONSTRAINT payroll_fss_registries_inactive CHECK (inactive_reason IS NULL OR state = 'cancelled')
);

COMMENT ON TABLE payroll_fss_registries IS
  'Реестры прямых выплат СФР (ФСС) из 1С (411): шапка, версия 1С, состояние; строки — payroll_fss_payments.';

-- Сентябрь 2026 (000000070) — реестр из файла, организация СУ-10 (разовый парсер 356 принимал только её).
INSERT INTO payroll_fss_registries (registry_guid, registry_number, registry_date, period_month, organization_inn, origin, state)
SELECT DISTINCT ON (registry_guid) registry_guid, registry_number, registry_date, period_month, '7736255508', 'file', 'active'
  FROM payroll_fss_payments
 ORDER BY registry_guid, id
ON CONFLICT (registry_guid) DO NOTHING;

ALTER TABLE payroll_fss_payments
  ADD COLUMN IF NOT EXISTS registry_id         BIGINT REFERENCES payroll_fss_registries(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS line_kind           TEXT NOT NULL DEFAULT '1c',
  ADD COLUMN IF NOT EXISTS root_line_id        BIGINT REFERENCES payroll_fss_payments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS sick_leave_doc      TEXT,
  ADD COLUMN IF NOT EXISTS id_fot_1c           INTEGER,
  ADD COLUMN IF NOT EXISTS source_amount_gross NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS source_ndfl         NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS source_amount       NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS source_date_from    DATE,
  ADD COLUMN IF NOT EXISTS source_date_to      DATE,
  ADD COLUMN IF NOT EXISTS source_days         INTEGER,
  ADD COLUMN IF NOT EXISTS reflect_in_salary   BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reflect_month       DATE,
  ADD COLUMN IF NOT EXISTS employee_manual     BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_by          UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by_name     TEXT;

UPDATE payroll_fss_payments p
   SET registry_id = r.id
  FROM payroll_fss_registries r
 WHERE p.registry_id IS NULL AND r.registry_guid = p.registry_guid;

UPDATE payroll_fss_payments
   SET source_amount_gross = amount_gross, source_ndfl = ndfl, source_amount = amount,
       source_date_from = date_from, source_date_to = date_to, source_days = days
 WHERE line_kind = '1c' AND source_amount IS NULL;

UPDATE payroll_fss_payments SET reflect_month = period_month WHERE reflect_month IS NULL;

ALTER TABLE payroll_fss_payments ALTER COLUMN registry_id SET NOT NULL;
ALTER TABLE payroll_fss_payments ALTER COLUMN reflect_month SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_line_kind') THEN
    ALTER TABLE payroll_fss_payments ADD CONSTRAINT payroll_fss_payments_line_kind CHECK (
      (line_kind = '1c' AND root_line_id IS NULL AND source_amount_gross IS NOT NULL AND source_ndfl IS NOT NULL
         AND source_amount IS NOT NULL)
      OR (line_kind = 'copy' AND source_amount_gross IS NULL AND source_ndfl IS NULL AND source_amount IS NULL
         AND source_date_from IS NULL AND source_date_to IS NULL AND source_days IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_reflect_month') THEN
    ALTER TABLE payroll_fss_payments ADD CONSTRAINT payroll_fss_payments_reflect_month
      CHECK (reflect_month = date_trunc('month', reflect_month)::date);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_source_amounts') THEN
    ALTER TABLE payroll_fss_payments ADD CONSTRAINT payroll_fss_payments_source_amounts CHECK (
      (source_amount_gross IS NULL OR source_amount_gross >= 0) AND (source_ndfl IS NULL OR source_ndfl >= 0)
      AND (source_amount IS NULL OR source_amount >= 0) AND (source_days IS NULL OR source_days >= 0)
      AND (source_date_from IS NULL OR source_date_to IS NULL OR source_date_from <= source_date_to));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_text_limits') THEN
    ALTER TABLE payroll_fss_payments ADD CONSTRAINT payroll_fss_payments_text_limits CHECK (
      (sick_leave_doc IS NULL OR length(sick_leave_doc) <= 300) AND (id_fot_1c IS NULL OR id_fot_1c > 0));
  END IF;
  -- Номер строки — внутри реестра; при новой версии 1С строки перенумеровываются в одной транзакции (DEFERRABLE).
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_line_unique') THEN
    ALTER TABLE payroll_fss_payments DROP CONSTRAINT payroll_fss_payments_line_unique;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_fss_payments_registry_line_unique') THEN
    ALTER TABLE payroll_fss_payments ADD CONSTRAINT payroll_fss_payments_registry_line_unique
      UNIQUE (registry_id, line_no) DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS payroll_fss_payments_registry_idx ON payroll_fss_payments (registry_id);
CREATE INDEX IF NOT EXISTS payroll_fss_payments_root_idx ON payroll_fss_payments (root_line_id) WHERE root_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payroll_fss_payments_reflect_idx
  ON payroll_fss_payments (employee_id, reflect_month) WHERE reflect_in_salary;

COMMENT ON COLUMN payroll_fss_payments.line_kind IS
  '1c — строка реестра 1С; copy — копия, сделанная в ФОТ (root_line_id — строка 1С; NULL — строка 1С удалена, копия осиротела).';
COMMENT ON COLUMN payroll_fss_payments.reflect_in_salary IS
  '«Отражать в ЗП»: amount вычитается из «Остатка к выплате» месяца reflect_month (411). По умолчанию false.';
COMMENT ON COLUMN payroll_fss_payments.source_amount IS 'На руки по 1С — неизменно; amount — рабочая сумма ФОТ.';

CREATE TABLE IF NOT EXISTS payroll_fss_journal (
  id               BIGSERIAL PRIMARY KEY,
  registry_id      BIGINT NOT NULL REFERENCES payroll_fss_registries(id) ON DELETE CASCADE,
  action           TEXT NOT NULL CHECK (action IN (
                     'api_new', 'api_replace', 'api_restore', 'api_adopt', 'api_cancel', 'edit', 'copy', 'delete')),
  revision_before  INTEGER,
  revision_after   INTEGER NOT NULL,
  version          BIGINT,
  line_id          BIGINT,
  changes          TEXT[] NOT NULL DEFAULT '{}',
  previous_header  JSONB,
  previous_lines   JSONB NOT NULL DEFAULT '[]'::jsonb,
  warnings         TEXT[] NOT NULL DEFAULT '{}',
  operation_id     UUID,
  data_api_key_id  UUID REFERENCES data_api_keys(id) ON DELETE SET NULL,
  body_sha256      TEXT CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$'),
  created_by       UUID REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_by_name  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payroll_fss_journal_registry_idx ON payroll_fss_journal (registry_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_fss_journal_operation_idx
  ON payroll_fss_journal (operation_id) WHERE operation_id IS NOT NULL;

COMMENT ON TABLE payroll_fss_journal IS 'Журнал реестров ФСС (411): приём из 1С и правки ФОТ со снимками «до».';

-- «К выплате» и подтверждения 1С: ФСС в ЗП — отдельно от выплат по ведомостям (старые записи — 0).
ALTER TABLE payroll_remainder_approvals ADD COLUMN IF NOT EXISTS fss NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_remainder_exports ADD COLUMN IF NOT EXISTS fss NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Остаток = Сумма − ведомости − ФСС в ЗП: прежние CHECK (391/394, без имени) — на именованные с fss.
DO $$
BEGIN
  ALTER TABLE payroll_remainder_approvals DROP CONSTRAINT IF EXISTS payroll_remainder_approvals_check;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_remainder_approvals_amount_fss') THEN
    ALTER TABLE payroll_remainder_approvals ADD CONSTRAINT payroll_remainder_approvals_amount_fss
      CHECK (fss >= 0 AND amount = net - paid - fss);
  END IF;
  ALTER TABLE payroll_remainder_exports DROP CONSTRAINT IF EXISTS payroll_remainder_exports_check;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payroll_remainder_exports_remainder_fss') THEN
    ALTER TABLE payroll_remainder_exports ADD CONSTRAINT payroll_remainder_exports_remainder_fss
      CHECK (fss >= 0 AND remainder = net - paid - fss);
  END IF;
END $$;

-- Право ключа data-API на приём реестров ФСС — выключено у всех.
ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_payroll_fss_import BOOLEAN NOT NULL DEFAULT false;

COMMIT;
