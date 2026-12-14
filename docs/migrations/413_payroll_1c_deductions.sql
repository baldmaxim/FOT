-- 413: Зарплата — удержания из 1С по API: займ, исполнительный документ, третье лицо, банковские издержки.
--
-- Зачем. 1С удерживает их из зарплаты — выплата на карту приходит в ФОТ уже уменьшенной, а «Остаток к выплате»
-- (= «Сумма» − ведомости − «ФСС в ЗП») их не знал и возвращал сотруднику. Решения пользователя 14.12.2026:
--   * 1С присылает снимок месяца по организации (POST /api/public/v1/payroll/deductions, право ключа
--     allow_payroll_deductions_import): все строки четырёх видов за организацию × месяц, новый снимок заменяет прежний;
--   * удержание вычитается из «Остатка к выплате» само, без галочек, с месяца начисления 2026-11 («Сумма» не меняется);
--     сентябрь и октябрь — только показ;
--   * виды ФОТ «Займ», «Удержание по исп. листу», «Алименты», «Банковские издержки по исп. листам» с ноября вручную не
--     вносят: совпадение с 1С в месяце — дубль (остаток не отдаётся, на экране ⚠).
--
-- Ключевые решения:
--   * payroll_1c_deduction_snapshots — снимок организация × месяц: версия 1С (назначается при формировании снимка, хранится
--     в очереди с телом), хеш содержимого (по отсортированным строкам), итог. Меньшая версия — stale, та же версия с
--     другим содержимым — конфликт.
--   * payroll_1c_deduction_lines — строки снимка как прислала 1С; employee_id — сопоставление при приёме (ID_FOT, затем
--     единственный код физлица); не найден — NULL (строка хранится, не вычитается). Организация, ГПХ, документ-источник
--     проверяются при каждом чтении (payroll-1c-deductions.rules.ts).
--   * payroll_1c_deduction_journal — каждая принятая версия: что было до (previous_lines), ключ, sha256 тела.
--   * «К выплате» (391) и подтверждения 1С (394) хранят удержания отдельно: deductions_1c; проверки — с ним.
--   * payroll_deduction_kinds.onec_deduction_code — какой вид 1С дублирует вид ФОТ.
--   * В «Оплачено» (payroll_paid_amounts) ничего не пишется.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Повторный запуск безопасен. Прежний бэкенд с миграцией работает: ненулевой вычет пишет
-- только новый, право ключа выключено у всех.
--
-- ПРОВЕРКА ПОСЛЕ МИГРАЦИИ (шаг деплоя; не 4 строки — стоп, разобраться):
--   SELECT name, onec_deduction_code FROM payroll_deduction_kinds WHERE onec_deduction_code IS NOT NULL ORDER BY name;
--
-- ОТКАТ БЭКЕНДА ПОСЛЕ ЗАПУСКА ИМПОРТА (прежний бэкенд не видит вычет — согласованная строка прошла бы с завышенной суммой):
--   1. UPDATE data_api_keys SET allow_payroll_remainder_read = false WHERE allow_payroll_remainder_read; — 1С не берёт
--      остаток и не подтверждает (запомнить, у каких ключей было включено);
--   2. DELETE FROM payroll_remainder_approvals WHERE deductions_1c <> 0; — эти отметки прежний бэкенд пропустил бы;
--   3. откатить бэкенд; проверки 413 не трогать: у оставшихся отметок вычет 0 — формула та же, что в 411; повторное
--      подтверждение прежним бэкендом строки с вычетом упадёт на проверке — безопасный отказ;
--   4. после возврата совместимой версии — вернуть право ключам и отметить «К выплате» заново (отметки времени отката
--      ворота отклонят: в них вычет 0).

BEGIN;

CREATE TABLE IF NOT EXISTS payroll_1c_deduction_snapshots (
  id                BIGSERIAL PRIMARY KEY,
  organization_inn  TEXT NOT NULL CHECK (organization_inn ~ '^[0-9]{10}$'),
  month             DATE NOT NULL CHECK (month = date_trunc('month', month)::date),
  version           BIGINT NOT NULL CHECK (version > 0),
  content_hash      TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  rows_count        INTEGER NOT NULL CHECK (rows_count >= 0),
  total             NUMERIC(14,2) NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  data_api_key_id   UUID REFERENCES data_api_keys(id) ON DELETE SET NULL,
  UNIQUE (organization_inn, month)
);

COMMENT ON TABLE payroll_1c_deduction_snapshots IS
  'Удержания из 1С (413): снимок организация × месяц — займ, исп. документ, третье лицо, банк. издержки. См. миграцию 413.';
COMMENT ON COLUMN payroll_1c_deduction_snapshots.version IS
  'Версия 1С: назначается при формировании снимка; меньшая — stale, та же с другим содержимым — конфликт.';

CREATE TABLE IF NOT EXISTS payroll_1c_deduction_lines (
  id              BIGSERIAL PRIMARY KEY,
  snapshot_id     BIGINT NOT NULL REFERENCES payroll_1c_deduction_snapshots(id) ON DELETE CASCADE,
  line_no         INTEGER NOT NULL CHECK (line_no > 0),
  employee_id     INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('loan_repayment', 'writ_deduction', 'third_party', 'bank_fees')),
  source          TEXT NOT NULL CHECK (source IN ('salary', 'bonus', 'dismissal', 'vacation', 'sick_leave', 'other')),
  amount          NUMERIC(12,2) NOT NULL CHECK (amount <> 0),
  full_name_1c    TEXT CHECK (full_name_1c IS NULL OR length(full_name_1c) <= 300),
  person_id_all   UUID,
  id_fot_1c       INTEGER,
  -- Как найден сотрудник: id_fot / id_all; не найден — not_found / id_all_mismatch / id_all_ambiguous.
  match_reason    TEXT NOT NULL CHECK (match_reason IN ('id_fot', 'id_all', 'not_found', 'id_all_mismatch', 'id_all_ambiguous')),
  UNIQUE (snapshot_id, line_no)
);

CREATE INDEX IF NOT EXISTS payroll_1c_deduction_lines_employee_idx
  ON payroll_1c_deduction_lines (employee_id) WHERE employee_id IS NOT NULL;

COMMENT ON TABLE payroll_1c_deduction_lines IS
  'Строки снимка удержаний 1С (413). employee_id NULL — сотрудник не найден: строка не вычитается, остаток похожего не отдаётся.';

CREATE TABLE IF NOT EXISTS payroll_1c_deduction_journal (
  id                BIGSERIAL PRIMARY KEY,
  organization_inn  TEXT NOT NULL,
  month             DATE NOT NULL,
  action            TEXT NOT NULL CHECK (action IN ('new', 'replaced')),
  version_before    BIGINT,
  version_after     BIGINT NOT NULL,
  rows_count        INTEGER NOT NULL,
  total             NUMERIC(14,2) NOT NULL,
  previous_lines    JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_api_key_id   UUID REFERENCES data_api_keys(id) ON DELETE SET NULL,
  body_sha256       TEXT CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payroll_1c_deduction_journal_month_idx
  ON payroll_1c_deduction_journal (organization_inn, month, id);

COMMENT ON TABLE payroll_1c_deduction_journal IS 'Журнал снимков удержаний 1С (413): принятые версии со строками «до».';

-- Право ключа data-API на приём удержаний — выключено у всех.
ALTER TABLE data_api_keys ADD COLUMN IF NOT EXISTS allow_payroll_deductions_import BOOLEAN NOT NULL DEFAULT false;

-- Какой вид 1С дублирует вид ФОТ: совпадение в месяце — дубль (остаток не отдаётся).
ALTER TABLE payroll_deduction_kinds ADD COLUMN IF NOT EXISTS onec_deduction_code TEXT;
ALTER TABLE payroll_deduction_kinds DROP CONSTRAINT IF EXISTS payroll_deduction_kinds_onec_code;
ALTER TABLE payroll_deduction_kinds ADD CONSTRAINT payroll_deduction_kinds_onec_code
  CHECK (onec_deduction_code IS NULL OR onec_deduction_code IN ('loan_repayment', 'writ_deduction', 'third_party', 'bank_fees'));
COMMENT ON COLUMN payroll_deduction_kinds.onec_deduction_code IS
  'Вид удержания 1С (413), который дублирует этот вид ФОТ; NULL — не дублирует.';

UPDATE payroll_deduction_kinds SET onec_deduction_code = 'loan_repayment'
 WHERE btrim(name) = 'Займ' AND onec_deduction_code IS DISTINCT FROM 'loan_repayment';
UPDATE payroll_deduction_kinds SET onec_deduction_code = 'writ_deduction'
 WHERE btrim(name) IN ('Удержание по исп. листу', 'Алименты') AND onec_deduction_code IS DISTINCT FROM 'writ_deduction';
UPDATE payroll_deduction_kinds SET onec_deduction_code = 'bank_fees'
 WHERE btrim(name) = 'Банковские издержки по исп. листам' AND onec_deduction_code IS DISTINCT FROM 'bank_fees';

-- «К выплате» и подтверждения 1С: удержания 1С — отдельно от выплат и ФСС (старые записи — 0).
ALTER TABLE payroll_remainder_approvals ADD COLUMN IF NOT EXISTS deductions_1c NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE payroll_remainder_exports ADD COLUMN IF NOT EXISTS deductions_1c NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Остаток = Сумма − ведомости − ФСС в ЗП − удержания 1С (сторно бывает — знак не ограничен; fss >= 0 — как в 411).
ALTER TABLE payroll_remainder_approvals DROP CONSTRAINT IF EXISTS payroll_remainder_approvals_amount_fss;
ALTER TABLE payroll_remainder_approvals DROP CONSTRAINT IF EXISTS payroll_remainder_approvals_amount_fss_ded;
ALTER TABLE payroll_remainder_approvals ADD CONSTRAINT payroll_remainder_approvals_amount_fss_ded
  CHECK (fss >= 0 AND amount = net - paid - fss - deductions_1c);
ALTER TABLE payroll_remainder_exports DROP CONSTRAINT IF EXISTS payroll_remainder_exports_remainder_fss;
ALTER TABLE payroll_remainder_exports DROP CONSTRAINT IF EXISTS payroll_remainder_exports_remainder_fss_ded;
ALTER TABLE payroll_remainder_exports ADD CONSTRAINT payroll_remainder_exports_remainder_fss_ded
  CHECK (fss >= 0 AND remainder = net - paid - fss - deductions_1c);

COMMIT;
