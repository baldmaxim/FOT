-- Откат 388: правка ведомостей в «Ведомостях 1С».
--
-- Порядок: сначала вернуть бэкенд на версию до 388, затем этот файл. Сделанные правки остаются в ведомостях; если в
-- журнале уже есть правки, откат останавливается — их записи пришлось бы удалить, а с ними и прежние значения.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM payroll_1c_payout_imports WHERE action = 'edit' OR source_format = 'manual') THEN
    RAISE EXCEPTION 'В журнале ведомостей есть правки из портала (%) — откат остановлен',
      (SELECT count(*) FROM payroll_1c_payout_imports WHERE action = 'edit' OR source_format = 'manual');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION payroll_1c_payout_api_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  doc RECORD;
  writer TEXT := COALESCE(current_setting('fot.payout_writer', true), '');
BEGIN
  IF writer = 'api' THEN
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

DROP INDEX IF EXISTS payroll_1c_payout_documents_source_identity_idx;
ALTER TABLE payroll_1c_payout_documents DROP CONSTRAINT IF EXISTS payroll_1c_payout_documents_source_identity_check;
ALTER TABLE payroll_1c_payout_documents
  DROP COLUMN IF EXISTS source_doc_number,
  DROP COLUMN IF EXISTS source_doc_date,
  DROP COLUMN IF EXISTS source_organization_inn;
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_edit_snapshot;
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_action_check;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_action_check
  CHECK (action IN ('new', 'replace', 'enrich', 'relink', 'cancel', 'restore', 'rollback', 'adopt', 'supersede'));
ALTER TABLE payroll_1c_payout_imports DROP CONSTRAINT IF EXISTS payroll_1c_payout_imports_source_format_check;
ALTER TABLE payroll_1c_payout_imports ADD CONSTRAINT payroll_1c_payout_imports_source_format_check
  CHECK (source_format IN ('zup2', 'external', 'api'));
COMMENT ON COLUMN payroll_1c_payout_imports.source_format IS NULL;

COMMIT;
