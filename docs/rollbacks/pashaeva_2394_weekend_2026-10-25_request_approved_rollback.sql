-- Rollback of docs/manual-migrations/pashaeva_2394_weekend_2026-10-25_request_approved.sql.
-- ASCII on purpose. NO COMMIT in this file.
--
-- Returns approval_status 'pending' and the previous updated_at of row 1146670 exactly from
-- metadata.weekend_request_fix and removes that key. One audit_logs row.
-- Stops if the fix is not applied or the row was edited after it, and if the timesheet
-- 16-31.10 of "Finansovy otdel" (approval 2801) is already approved: a pending day under an
-- approved timesheet would never reach a decision; return the timesheet to rework first.
--
-- Run in interactive psql:
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i ~/pashaeva_2394_weekend_2026-10-25_request_approved_rollback.sql
-- Compare the output with the \echo text at the end, then type COMMIT; or ROLLBACK;

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $undo$
DECLARE
  c_employee CONSTANT integer := 2394;
  c_row      CONSTANT bigint := 1146670;
  c_fix      CONSTANT text := 'pashaeva_2394_weekend_2026-10-25_request_approved';
  v_actual   text;
  v_count    integer;
BEGIN
  PERFORM 1 FROM attendance_adjustments WHERE id = c_row FOR UPDATE;

  SELECT id::text || ' ' || work_date::text || ' ' || approval_status || ' '
         || COALESCE(metadata->'weekend_request_fix'->>'fix', '-') || ' '
         || COALESCE(metadata->'weekend_request_fix'->>'prev_approval_status', '-') || ' '
         || COALESCE((updated_at = (metadata->'weekend_request_fix'->>'at')::timestamptz)::text, 'false')
    INTO v_actual
    FROM attendance_adjustments
   WHERE id = c_row AND employee_id = c_employee;
  IF v_actual IS DISTINCT FROM '1146670 2026-10-25 auto_approved ' || c_fix || ' pending true' THEN
    RAISE EXCEPTION 'STOP: row 1146670 is not as the fix left it: %', COALESCE(v_actual, '(none)');
  END IF;

  SELECT status INTO v_actual FROM timesheet_approvals WHERE id = 2801 FOR UPDATE;
  IF v_actual = 'approved' THEN
    RAISE EXCEPTION 'STOP: approval 2801 is approved; return it to rework first';
  END IF;

  INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
  VALUES (NULL, 'UPDATE_TIMESHEET_ENTRY', 'attendance_adjustment', c_row::text, jsonb_build_object(
    'source', 'manual_sql',
    'fix', c_fix || '_rollback',
    'employee_id', c_employee,
    'work_date', '2026-10-25',
    'approval_status_before', 'auto_approved',
    'approval_status_after', 'pending'));

  UPDATE attendance_adjustments a
     SET approval_status = a.metadata->'weekend_request_fix'->>'prev_approval_status',
         updated_at = (a.metadata->'weekend_request_fix'->>'prev_updated_at')::timestamptz,
         metadata = a.metadata - 'weekend_request_fix'
   WHERE a.id = c_row AND a.employee_id = c_employee AND a.metadata ? 'weekend_request_fix';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'STOP: updated % rows, expected 1', v_count;
  END IF;
END
$undo$;

SELECT id, work_date, hours_override, approval_status,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_utc,
       metadata ? 'weekend_request_fix' AS fix_key
  FROM attendance_adjustments
 WHERE id = 1146670;

\echo
\echo 'Expected: 1146670, 2026-10-25, 8.00, pending, updated_at_utc 2026-11-18T11:25:47.197000Z, fix_key f.'
\echo 'Then type COMMIT; (or ROLLBACK;).'
