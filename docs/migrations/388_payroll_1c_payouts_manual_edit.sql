-- 388: «Ведомости 1С» — правка ведомости и её строк в портале.
--
-- Зачем (решение пользователя 01.12.2026). Кнопку «Загрузить из 1С» убрали: ведомости приходят по API. В журнале
-- «Ведомости 1С» правят шапку (дата, номер, организация, период, вид, комментарий) и строки (ФИО в 1С, сотрудник ФОТ,
-- месяц, сумма, основание). Итог ведомости меняется вместе с суммой строки.
--
--  - Триггер 379 пропускает правку из портала: SET LOCAL fot.payout_writer = 'manual' (как 'api'). Скрипты и ручной SQL
--    ведомость из API по-прежнему не меняют.
--  - Журнал payroll_1c_payout_imports: действие 'edit', источник 'manual', прежние шапка и строки — обязательны.
--  - source_doc_number / source_doc_date / source_organization_inn — номер, дата и организация ведомости до первой их
--    правки в ФОТ. Ведомость, загруженную не по API (файл, регистр, генератор — свой ГУИД), 1С находит по номеру и дате:
--    после правки — и по прежним, и по новым. Иначе 1С прислала бы её как новую — вторая копия, «Выплаты на карту» вдвое.
--  - Новая версия ведомости из 1С по API заменяет правку данных 1С; сотрудник и месяц строки, выбранные в ФОТ,
--    сохраняются (carryFotDecisions). line_key и content_hash при правке не меняются — это опознание строки и
--    документа 1С.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА (новый читает source_*); прежний бэкенд с ней работает. Повторный запуск безопасен.
-- Откат — docs/rollbacks/388_payroll_1c_payouts_manual_edit_rollback.sql.

BEGIN;

CREATE OR REPLACE FUNCTION payroll_1c_payout_api_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc RECORD;
  writer TEXT := COALESCE(current_setting('fot.payout_writer', true), '');
BEGIN
  IF writer IN ('api', 'manual') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_TABLE_NAME = 'payroll_1c_payout_documents' THEN
    IF OLD.origin = 'api' OR (TG_OP = 'UPDATE' AND NEW.origin = 'api') THEN
      RAISE EXCEPTION 'Ведомость № % от % пришла из 1С по API — менять её можно только через API', OLD.doc_number, OLD.doc_date;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  SELECT d.origin, d.doc_number, d.doc_date INTO doc
    FROM payroll_1c_payout_documents d
   WHERE d.id = CASE WHEN TG_OP = 'INSERT' THEN NEW.document_id ELSE OLD.document_id END;
  IF doc.origin IS DISTINCT FROM 'api' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.employee_id IS NULL AND OLD.employee_id IS NOT NULL
     AND (to_jsonb(NEW) - 'employee_id') = (to_jsonb(OLD) - 'employee_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Ведомость № % от % пришла из 1С по API — менять её строки можно только через API', doc.doc_number, doc.doc_date;
END;
$$;

ALTER TABLE payroll_1c_payout_documents
  ADD COLUMN IF NOT EXISTS source_doc_number TEXT,
  ADD COLUMN IF NOT EXISTS source_doc_date DATE,
  ADD COLUMN IF NOT EXISTS source_organization_inn TEXT;
ALTER TABLE payroll_1c_payout_documents DROP CONSTRAINT IF EXISTS payroll_1c_payout_documents_source_identity_check;
ALTER TABLE payroll_1c_payout_documents ADD CONSTRAINT payroll_1c_payout_documents_source_identity_check CHECK (
  (source_doc_number IS NULL AND source_doc_date IS NULL AND source_organization_inn IS NULL)
  OR (source_doc_number IS NOT NULL AND source_doc_date IS NOT NULL AND source_organization_inn IS NOT NULL));
CREATE INDEX IF NOT EXISTS payroll_1c_payout_documents_source_identity_idx
  ON payroll_1c_payout_documents (source_organization_inn, source_doc_number, source_doc_date) WHERE source_doc_number IS NOT NULL;

ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_action_check;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_action_check
  CHECK (action IN ('new', 'replace', 'enrich', 'relink', 'cancel', 'restore', 'rollback', 'adopt', 'supersede', 'edit'));
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_source_format_check;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_source_format_check
  CHECK (source_format IN ('zup2', 'external', 'api', 'manual'));
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_edit_snapshot;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_edit_snapshot
  CHECK (action <> 'edit' OR (previous_header IS NOT NULL AND previous_lines IS NOT NULL));

COMMENT ON COLUMN payroll_1c_payout_documents.source_doc_number IS
  'Номер ведомости до первой правки номера, даты или организации в «Ведомостях 1С» (388); NULL — не правили. Приём из 1С '
  'по API ищет ведомость без своего ГУИДа и по этим реквизитам.';
COMMENT ON COLUMN payroll_1c_payout_imports.source_format IS
  'zup2 / external — файл (кнопка до 388), api — 1С по API, manual — правка в «Ведомостях 1С» (388).';

COMMIT;
