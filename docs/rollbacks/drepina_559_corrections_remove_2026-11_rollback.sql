-- Undo of docs/manual-migrations/drepina_559_corrections_remove_2026-11.sql
-- ASCII on purpose. NO COMMIT in this file.
--
-- Puts back the 17 rows of batch 'drepina-559-2026-11-corrections' from ops_removed_rows with
-- their original ids and values (adjustment 1160315, requests 10990/12664/12981/13219, their
-- history, documents 26231/28047/28353 and 6 document links), marks approval 3116 for rebuild
-- (the worker makes a new revision with 2026-11-12 = 8 h again) and empties the batch.
-- Columns added to these tables after the fix come back as NULL.
-- Refuses to run if the batch is incomplete, any id is taken again, approval 3116 was reopened
-- or 1C already took a November version: a late undo must not rewrite what 1C accepted.
--
-- Run in interactive psql:
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i /tmp/drepina_559_corrections_remove_2026-11_rollback.sql
-- Check the output, then within 3 minutes type COMMIT; or ROLLBACK;
-- After 3 idle minutes the server closes the session and everything is rolled back.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $undo$
DECLARE
  c_batch      CONSTANT text     := 'drepina-559-2026-11-corrections';
  c_adjustment CONSTANT bigint   := 1160315;
  c_requests   CONSTANT bigint[] := ARRAY[10990, 12664, 12981, 13219];
  c_history    CONSTANT bigint[] := ARRAY[4917, 7719, 7722];
  c_documents  CONSTANT bigint[] := ARRAY[26231, 28047, 28353];
  c_links      CONSTANT bigint[] := ARRAY[30195, 30196, 32610, 32611, 33002, 33003];
  c_approval   CONSTANT bigint   := 3116;
  v_actual     text;
  v_n          integer;
BEGIN
  PERFORM 1 FROM timesheet_approvals WHERE id = c_approval FOR UPDATE;
  PERFORM 1 FROM ops_removed_rows WHERE batch = c_batch FOR UPDATE;

  SELECT string_agg(source_table || ':' || n, ';' ORDER BY source_table)
    INTO v_actual
    FROM (SELECT source_table, count(*) AS n FROM ops_removed_rows
           WHERE batch = c_batch GROUP BY source_table) s;
  IF v_actual IS DISTINCT FROM 'attendance_adjustments:1;document_links:6;documents:3;'
                               'leave_request_history:3;leave_requests:4' THEN
    RAISE EXCEPTION 'STOP: batch % is not the 17 archived rows: %', c_batch, v_actual;
  END IF;

  SELECT (SELECT count(*) FROM attendance_adjustments WHERE id = c_adjustment)
       + (SELECT count(*) FROM leave_requests WHERE id = ANY (c_requests))
       + (SELECT count(*) FROM leave_request_history WHERE id = ANY (c_history))
       + (SELECT count(*) FROM documents WHERE id = ANY (c_documents))
       + (SELECT count(*) FROM document_links WHERE id = ANY (c_links))
    INTO v_n;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: % of the ids exist again', v_n;
  END IF;

  SELECT concat_ws('|', status, (unlocked_at IS NULL)) INTO v_actual
    FROM timesheet_approvals WHERE id = c_approval;
  IF v_actual IS DISTINCT FROM 'approved|t' THEN
    RAISE EXCEPTION 'STOP: approval 3116 is not approved and closed: %', v_actual;
  END IF;

  SELECT count(*) INTO v_n
    FROM timesheet_1c_exports x
    JOIN timesheet_versions v ON v.id = x.version_id
   WHERE v.approval_id IN (3116, 3117);
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: 1C already took a November version of Sklad-snabzheniya (% acks)', v_n;
  END IF;

  INSERT INTO leave_requests
  SELECT (jsonb_populate_record(NULL::leave_requests, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'leave_requests'
   ORDER BY source_pk::bigint;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 4 THEN RAISE EXCEPTION 'STOP: restored % requests, expected 4', v_n; END IF;

  INSERT INTO leave_request_history
  SELECT (jsonb_populate_record(NULL::leave_request_history, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'leave_request_history'
   ORDER BY source_pk::bigint;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 3 THEN RAISE EXCEPTION 'STOP: restored % history rows, expected 3', v_n; END IF;

  INSERT INTO documents
  SELECT (jsonb_populate_record(NULL::documents, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'documents'
   ORDER BY source_pk::bigint;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 3 THEN RAISE EXCEPTION 'STOP: restored % documents, expected 3', v_n; END IF;

  INSERT INTO document_links
  SELECT (jsonb_populate_record(NULL::document_links, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'document_links'
   ORDER BY source_pk::bigint;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 6 THEN RAISE EXCEPTION 'STOP: restored % document links, expected 6', v_n; END IF;

  INSERT INTO attendance_adjustments
  SELECT (jsonb_populate_record(NULL::attendance_adjustments, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'attendance_adjustments';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'STOP: restored % adjustments, expected 1', v_n; END IF;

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

  DELETE FROM ops_removed_rows WHERE batch = c_batch;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 17 THEN RAISE EXCEPTION 'STOP: emptied % archive rows, expected 17', v_n; END IF;
END
$undo$;

SELECT (SELECT count(*) FROM attendance_adjustments WHERE id = 1160315) AS adjustments,
       (SELECT count(*) FROM leave_requests WHERE id IN (10990, 12664, 12981, 13219)) AS requests,
       (SELECT count(*) FROM leave_request_history WHERE id IN (4917, 7719, 7722)) AS history,
       (SELECT count(*) FROM documents WHERE id IN (26231, 28047, 28353)) AS documents,
       (SELECT count(*) FROM document_links
         WHERE id IN (30195, 30196, 32610, 32611, 33002, 33003)) AS links,
       (SELECT count(*) FROM ops_removed_rows WHERE batch = 'drepina-559-2026-11-corrections') AS archive_left,
       (SELECT version_dirty_at IS NOT NULL FROM timesheet_approvals WHERE id = 3116) AS rebuild_3116;

\echo ''
\echo 'Expected: adjustments 1 | requests 4 | history 3 | documents 3 | links 6 | archive_left 0 | rebuild_3116 t'
\echo 'If it matches, type COMMIT; otherwise ROLLBACK;'
