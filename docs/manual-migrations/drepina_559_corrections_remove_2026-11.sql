-- One-off data fix, not a migration. ASCII on purpose. NO COMMIT in this file.
--
-- Drepina N.L. (employee_id = 559): remove every November 2026 timesheet correction from the
-- portal, keep a copy in the DB only (table ops_removed_rows, batch below).
--
--   attendance_adjustments 1160315   2026-11-12, object "ZhK Zil 18,19,27", 8.00 h
--   leave_requests (time_correction) 10990 2026-11-02 cancelled
--                                    12664 2026-11-12 approved (wrote 1160315)
--                                    12981 2026-11-20 pending
--                                    13219 2026-11-24 rejected
--   leave_request_history            4917, 7719, 7722 (deleted by ON DELETE CASCADE)
--   documents (request attachments)  26231, 28047, 28353; document_links 30195, 30196,
--                                    32610, 32611, 33002, 33003. R2 objects are kept.
-- Not touched: vacation request 11006 (rejected) and document 26230 (not a correction).
--
-- After the fix 2026-11-12 is "N" (no SKUD), days 9 -> 8, hours 71 -> 63.
-- Approval 3116 (Sklad-snabzheniya, 2026-11-01..15) is approved; its version 2421 (revision 1)
-- holds 2026-11-12 = 8 h and was never taken by 1C. It is marked for rebuild exactly like
-- markVersionDirtyForOperatorRebuild (timesheet-version-maintenance.ts): the backend worker
-- (every 60 s) creates revision 2 with source = 'rebuild'. Revision 1 stays in the DB.
-- The "Edinyi 1C" file exported on 2026-12-02 14:08 MSK still has the 8 h: export it again.
--
-- Any difference from the expected state raises STOP and nothing is applied.
--
-- Run in interactive psql (see DEPLOY.md for DATABASE_URL and PGSSLROOTCERT):
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i /tmp/drepina_559_corrections_remove_2026-11.sql
-- Compare the output with the \echo text at the end, then within 3 minutes type one of:
--   COMMIT;
--   ROLLBACK;
-- After 3 idle minutes the server closes the session and everything is rolled back.
--
-- Undo after COMMIT:
--   docs/rollbacks/drepina_559_corrections_remove_2026-11_rollback.sql

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

-- Archive of rows removed by one-off SQL. Not read by the application.
CREATE TABLE IF NOT EXISTS public.ops_removed_rows (
  id           bigserial   PRIMARY KEY,
  batch        text        NOT NULL,
  source_table text        NOT NULL,
  source_pk    text        NOT NULL,
  row_data     jsonb       NOT NULL,
  reason       text,
  removed_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ops_removed_rows_batch_row_key UNIQUE (batch, source_table, source_pk)
);
COMMENT ON TABLE public.ops_removed_rows IS
  'Rows removed by one-off SQL from docs/manual-migrations; restore with docs/rollbacks. Not used by the app.';

DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_readonly') THEN
    GRANT SELECT ON public.ops_removed_rows TO mcp_readonly;
  END IF;
END
$grant$;

DO $fix$
DECLARE
  c_employee   CONSTANT integer  := 559;
  c_batch      CONSTANT text     := 'drepina-559-2026-11-corrections';
  c_reason     CONSTANT text     := 'November 2026 corrections of employee 559 removed from the portal on request';
  c_adjustment CONSTANT bigint   := 1160315;
  c_requests   CONSTANT bigint[] := ARRAY[10990, 12664, 12981, 13219];
  c_history    CONSTANT bigint[] := ARRAY[4917, 7719, 7722];
  c_documents  CONSTANT bigint[] := ARRAY[26231, 28047, 28353];
  c_links      CONSTANT bigint[] := ARRAY[30195, 30196, 32610, 32611, 33002, 33003];
  c_approval   CONSTANT bigint   := 3116;
  c_object     CONSTANT text     := '61cd81b6-1a8c-46e0-b1a7-844cf8ca2db0';
  v_expected   text;
  v_actual     text;
  v_n          integer;
BEGIN
  PERFORM 1 FROM timesheet_approvals WHERE id IN (3116, 3117) FOR UPDATE;
  PERFORM 1 FROM attendance_adjustments
   WHERE employee_id = c_employee AND work_date BETWEEN DATE '2026-11-01' AND DATE '2026-11-30' FOR UPDATE;
  PERFORM 1 FROM leave_requests WHERE employee_id = c_employee FOR UPDATE;
  PERFORM 1 FROM documents WHERE id = ANY (c_documents) OR leave_request_id = ANY (c_requests) FOR UPDATE;

  -- 1. November adjustments of 559: exactly the one written by approving 12664.
  SELECT string_agg(concat_ws('|', id, employee_id, to_char(work_date, 'YYYY-MM-DD'), status, hours_override,
                              source_type, source_id, approval_status,
                              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')), ';' ORDER BY id)
    INTO v_actual
    FROM attendance_adjustments
   WHERE employee_id = c_employee AND work_date BETWEEN DATE '2026-11-01' AND DATE '2026-11-30';
  v_expected := '1160315|559|2026-11-12|manual|8.00|manual_object|' || c_object
             || '|auto_approved|2026-12-01 10:28:57.780000';
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'STOP: November adjustments of 559 changed: %', v_actual;
  END IF;

  -- 2. November time_correction requests of 559: exactly these four, same status.
  SELECT string_agg(concat_ws('|', id, employee_id, request_type, status,
                              to_char(COALESCE(correction_date, start_date), 'YYYY-MM-DD'),
                              correction_hours, correction_object_id), ';' ORDER BY id)
    INTO v_actual
    FROM leave_requests
   WHERE id = ANY (c_requests)
      OR (employee_id = c_employee
          AND request_type = 'time_correction'
          AND (COALESCE(correction_date, start_date) BETWEEN DATE '2026-11-01' AND DATE '2026-11-30'
               OR end_date BETWEEN DATE '2026-11-01' AND DATE '2026-11-30'
               OR EXISTS (SELECT 1 FROM unnest(selected_dates) AS d
                           WHERE d BETWEEN DATE '2026-11-01' AND DATE '2026-11-30')));
  v_expected := '10990|559|time_correction|cancelled|2026-11-02|8.00|' || c_object
             || ';12664|559|time_correction|approved|2026-11-12|8.00|' || c_object
             || ';12981|559|time_correction|pending|2026-11-20|0.00|' || c_object
             || ';13219|559|time_correction|rejected|2026-11-24|8.00|' || c_object;
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'STOP: November correction requests of 559 changed: %', v_actual;
  END IF;

  -- 3. Their history.
  SELECT string_agg(concat_ws('|', id, request_id, action), ';' ORDER BY id)
    INTO v_actual
    FROM leave_request_history
   WHERE request_id = ANY (c_requests);
  IF v_actual IS DISTINCT FROM '4917|10990|cancelled;7719|12664|approved;7722|13219|rejected' THEN
    RAISE EXCEPTION 'STOP: history of the requests changed: %', v_actual;
  END IF;

  -- 4. Their attachments and links; nothing else points at these documents or at the adjustment.
  SELECT string_agg(concat_ws('|', id, employee_id, leave_request_id, category), ';' ORDER BY id)
    INTO v_actual
    FROM documents
   WHERE id = ANY (c_documents) OR leave_request_id = ANY (c_requests);
  IF v_actual IS DISTINCT FROM '26231|559|10990|leave_request_attachment;28047|559|12981|leave_request_attachment;'
                               '28353|559|13219|leave_request_attachment' THEN
    RAISE EXCEPTION 'STOP: attachments of the requests changed: %', v_actual;
  END IF;

  SELECT string_agg(concat_ws('|', id, document_id, entity_type, entity_id), ';' ORDER BY id)
    INTO v_actual
    FROM document_links
   WHERE document_id = ANY (c_documents)
      OR (entity_type = 'leave_request' AND entity_id = ANY (c_requests::text[]))
      OR (entity_type = 'attendance_adjustment' AND entity_id = c_adjustment::text);
  IF v_actual IS DISTINCT FROM '30195|26231|employee|559;30196|26231|leave_request|10990;'
                               '32610|28047|employee|559;32611|28047|leave_request|12981;'
                               '33002|28353|employee|559;33003|28353|leave_request|13219' THEN
    RAISE EXCEPTION 'STOP: document links changed: %', v_actual;
  END IF;

  SELECT (SELECT count(*) FROM payslips WHERE document_id = ANY (c_documents))
       + (SELECT count(*) FROM patent_payment_receipts WHERE document_id = ANY (c_documents))
       + (SELECT count(*) FROM hr_ocr_jobs WHERE document_id = ANY (c_documents))
       + (SELECT count(*) FROM employee_hr_ocr_conflicts WHERE document_id = ANY (c_documents))
       + (SELECT count(*) FROM payroll_vacation_balance_counted_leaves WHERE leave_request_id = ANY (c_requests))
    INTO v_n;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: % other rows reference the documents or requests', v_n;
  END IF;

  -- 5. Approval 3116: approved, not reopened, not being rebuilt, latest version 2421 rev 1,
  --    and neither half of November was taken by 1C.
  SELECT string_agg(concat_ws('|', a.id, a.status, (a.unlocked_at IS NULL), (a.version_dirty_at IS NULL),
                              a.version_dirty_seq, v.id, v.revision), ';' ORDER BY a.id)
    INTO v_actual
    FROM timesheet_approvals a
    LEFT JOIN LATERAL (
      SELECT tv.id, tv.revision FROM timesheet_versions tv
       WHERE tv.approval_id = a.id ORDER BY tv.revision DESC LIMIT 1
    ) v ON true
   WHERE a.id IN (3116, 3117);
  IF v_actual IS DISTINCT FROM '3116|approved|t|t|0|2421|1;3117|approved|t|t|0|2422|1' THEN
    RAISE EXCEPTION 'STOP: approvals 3116/3117 changed: %', v_actual;
  END IF;

  SELECT count(*) INTO v_n
    FROM timesheet_1c_exports x
    JOIN timesheet_versions v ON v.id = x.version_id
   WHERE v.approval_id IN (3116, 3117);
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: 1C already took a November version of Sklad-snabzheniya (% acks)', v_n;
  END IF;

  IF EXISTS (SELECT 1 FROM ops_removed_rows WHERE batch = c_batch) THEN
    RAISE EXCEPTION 'STOP: batch % is already archived', c_batch;
  END IF;

  -- Archive: full rows as jsonb.
  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'attendance_adjustments', t.id::text, to_jsonb(t), c_reason
    FROM attendance_adjustments t WHERE t.id = c_adjustment;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'STOP: archived % adjustments, expected 1', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'leave_requests', t.id::text, to_jsonb(t), c_reason
    FROM leave_requests t WHERE t.id = ANY (c_requests);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 4 THEN RAISE EXCEPTION 'STOP: archived % requests, expected 4', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'leave_request_history', t.id::text, to_jsonb(t), c_reason
    FROM leave_request_history t WHERE t.id = ANY (c_history);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 3 THEN RAISE EXCEPTION 'STOP: archived % history rows, expected 3', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'documents', t.id::text, to_jsonb(t), c_reason
    FROM documents t WHERE t.id = ANY (c_documents);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 3 THEN RAISE EXCEPTION 'STOP: archived % documents, expected 3', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'document_links', t.id::text, to_jsonb(t), c_reason
    FROM document_links t WHERE t.id = ANY (c_links);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 6 THEN RAISE EXCEPTION 'STOP: archived % document links, expected 6', v_n; END IF;

  -- Delete: links and documents first (documents.leave_request_id is NO ACTION),
  -- then requests (history goes by CASCADE), then the adjustment.
  DELETE FROM document_links WHERE id = ANY (c_links);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 6 THEN RAISE EXCEPTION 'STOP: deleted % document links, expected 6', v_n; END IF;

  DELETE FROM documents WHERE id = ANY (c_documents);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 3 THEN RAISE EXCEPTION 'STOP: deleted % documents, expected 3', v_n; END IF;

  DELETE FROM leave_requests WHERE id = ANY (c_requests);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 4 THEN RAISE EXCEPTION 'STOP: deleted % requests, expected 4', v_n; END IF;

  SELECT count(*) INTO v_n FROM leave_request_history WHERE id = ANY (c_history) OR request_id = ANY (c_requests);
  IF v_n <> 0 THEN RAISE EXCEPTION 'STOP: % history rows left after cascade', v_n; END IF;

  DELETE FROM attendance_adjustments WHERE id = c_adjustment;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'STOP: deleted % adjustments, expected 1', v_n; END IF;

  -- Same as markVersionDirtyForOperatorRebuild: the worker builds revision 2 of approval 3116.
  UPDATE timesheet_approvals
     SET version_dirty_seq          = version_dirty_seq + 1,
         version_dirty_at           = clock_timestamp(),
         version_rebuild_attempts   = 0,
         version_rebuild_after      = NULL,
         version_rebuild_last_error = NULL
   WHERE id = c_approval
     AND status = 'approved'
     AND unlocked_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'STOP: approval 3116 not marked for rebuild'; END IF;
END
$fix$;

-- CHECK AFTER
SELECT source_table, count(*) AS archived
  FROM ops_removed_rows
 WHERE batch = 'drepina-559-2026-11-corrections'
 GROUP BY source_table
 ORDER BY source_table;

SELECT (SELECT count(*) FROM attendance_adjustments
         WHERE employee_id = 559 AND work_date BETWEEN DATE '2026-11-01' AND DATE '2026-11-30') AS nov_adjustments,
       (SELECT count(*) FROM leave_requests
         WHERE employee_id = 559 AND request_type = 'time_correction'
           AND COALESCE(correction_date, start_date) BETWEEN DATE '2026-11-01' AND DATE '2026-11-30') AS nov_requests,
       (SELECT count(*) FROM documents WHERE id IN (26231, 28047, 28353)) AS documents,
       (SELECT version_dirty_at IS NOT NULL FROM timesheet_approvals WHERE id = 3116) AS rebuild_3116;

\echo ''
\echo 'Expected:'
\echo '  archived: attendance_adjustments 1, document_links 6, documents 3, leave_request_history 3, leave_requests 4'
\echo '  nov_adjustments 0 | nov_requests 0 | documents 0 | rebuild_3116 t'
\echo 'If it matches, type COMMIT; otherwise ROLLBACK;'
