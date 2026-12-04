-- One-off data fix, not a migration. ASCII on purpose. NO COMMIT in this file.
--
-- Pashaeva L.R. (employee_id = 2394, tab 22592), Sunday 25.10.2026, object "Ofis Polkovaya", 8 h.
--
-- Why the day waits for a decision although the work was approved:
--   23.10 15:21  Maseeva A.A. approved the request "Rabota v vyhodnoy" 11098 for 25.10; the portal
--                wrote its approved 'work' row (1134707).
--   13.11        the ZUP align run 6ec1adb4 replaced all rows of the day with one ZUP row 1146670
--                (10 h, auto_approved) and deleted 1134707 (removed_adjustment_ids in audit_logs).
--   18.11 14:25  Fetisova A.A. changed the hours 10 -> 8. The portal re-checked the weekend day:
--                "approved work on this date" was looked up only as a 'work' row, which was gone,
--                so the row became 'pending' at Maseeva's again.
--   04.12        the timesheet of "Finansovy otdel" 16-31.10 (approval 2801) was submitted again;
--                it cannot be approved while 1146670 is pending, so October is not closed and the
--                payslip in the personal cabinet says "not ready yet".
--
-- The portal rule: an edit of a weekend day with an approved request is counted at once
-- (auto_approved). Request 11098 was approved by Maseeva herself, the weekend responsible of the
-- department, so no second stage was due. This file sets exactly that on 1146670. Only approval_status and updated_at
-- change; hours, object, reason and authors stay. metadata.weekend_request_fix keeps the previous
-- status and updated_at for the rollback. One audit_logs row (UPDATE_TIMESHEET_ENTRY).
-- The server fix makes the portal do this by itself next time (request approved by the weekend
-- responsible, its 'work' row gone).
--
-- Nothing else is touched: approval 2801 stays 'submitted'; HR approves it in the portal after
-- COMMIT (approval rebuilds the timesheet version itself). The portal sends HR the notification
-- "timesheet is ready for approval" only for decisions made in the portal: tell HR in person.
--
-- Any difference from the expected state raises STOP and nothing is applied.
-- A second run stops with "already applied".
--
-- Run in interactive psql (see DEPLOY.md for DATABASE_URL and PGSSLROOTCERT):
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i ~/pashaeva_2394_weekend_2026-10-25_request_approved.sql
-- Compare the output with the \echo text at the end, then type one of:
--   COMMIT;
--   ROLLBACK;
-- Rows stay locked until then, so do not leave the session open
-- (idle_in_transaction_session_timeout rolls it back after 3 minutes).
--
-- Undo after COMMIT:
--   docs/rollbacks/pashaeva_2394_weekend_2026-10-25_request_approved_rollback.sql

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $fix$
DECLARE
  c_employee CONSTANT integer := 2394;
  c_row      CONSTANT bigint := 1146670;
  c_request  CONSTANT bigint := 11098;
  c_approval CONSTANT bigint := 2801;
  c_object   CONSTANT text := '5e919f10-f345-4f85-ac7e-1a41890aa008';
  c_fix      CONSTANT text := 'pashaeva_2394_weekend_2026-10-25_request_approved';
  -- 'ZUP' in Cyrillic, as UTF-8 bytes (the file stays ASCII).
  c_reason   CONSTANT text := convert_from('\xd097d0a3d09f'::bytea, 'UTF8');
  v_actual   text;
  v_count    integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM employees
     WHERE id = c_employee AND tab_number = '22592' AND sigur_employee_id = 142095
  ) THEN
    RAISE EXCEPTION 'STOP: employee 2394 (tab 22592) not found';
  END IF;

  PERFORM 1 FROM attendance_adjustments
   WHERE employee_id = c_employee AND work_date = DATE '2026-10-25'
   ORDER BY id
     FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM attendance_adjustments WHERE id = c_row AND metadata ? 'weekend_request_fix'
  ) THEN
    RAISE EXCEPTION 'STOP: already applied (metadata.weekend_request_fix is present), nothing to do';
  END IF;

  -- Preconditions: the day has exactly this one row, pending, as Fetisova left it on 18.11.
  SELECT string_agg(
           id::text || ' ' || work_date::text || ' ' || status || ' ' || source_type || ' '
             || source_id || ' ' || COALESCE(hours_override::text, 'null') || ' '
             || COALESCE(metadata->>'object_id', '-') || ' ' || approval_status || ' '
             || COALESCE(approved_by::text, 'nobody') || ' '
             || (reason IS NOT DISTINCT FROM c_reason)::text || ' '
             || to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           E'\n' ORDER BY id)
    INTO v_actual
    FROM attendance_adjustments
   WHERE employee_id = c_employee AND work_date = DATE '2026-10-25';
  IF v_actual IS DISTINCT FROM
    '1146670 2026-10-25 manual manual_object 5e919f10-f345-4f85-ac7e-1a41890aa008 8.00 '
    || '5e919f10-f345-4f85-ac7e-1a41890aa008 pending nobody true 2026-11-18T11:25:47.197000Z' THEN
    RAISE EXCEPTION 'STOP: day 25.10 differs from expected:%', E'\n' || COALESCE(v_actual, '(none)');
  END IF;

  -- The request is still approved and covers 25.10.
  IF NOT EXISTS (
    SELECT 1 FROM leave_requests
     WHERE id = c_request AND employee_id = c_employee AND request_type = 'work'
       AND status = 'approved' AND DATE '2026-10-25' = ANY(selected_dates)
  ) THEN
    RAISE EXCEPTION 'STOP: request 11098 is not an approved work request for 25.10';
  END IF;

  -- The timesheet 16-31.10 is submitted and waits only for this day.
  SELECT a.status || ' ' || (a.unlocked_at IS NULL)::text INTO v_actual
    FROM timesheet_approvals a
   WHERE a.id = c_approval AND a.start_date = DATE '2026-10-16' AND a.end_date = DATE '2026-10-31'
     FOR UPDATE;
  IF v_actual IS DISTINCT FROM 'submitted true' THEN
    RAISE EXCEPTION 'STOP: approval 2801 is not submitted: %', COALESCE(v_actual, '(none)');
  END IF;

  SELECT string_agg(x.id::text || ' ' || x.employee_id::text || ' ' || x.work_date::text, ', ' ORDER BY x.id)
    INTO v_actual
    FROM attendance_adjustments x
    JOIN timesheet_approval_employees t ON t.employee_id = x.employee_id AND t.approval_id = c_approval
   WHERE x.approval_status = 'pending'
     AND x.work_date BETWEEN DATE '2026-10-16' AND DATE '2026-10-31';
  IF v_actual IS DISTINCT FROM '1146670 2394 2026-10-25' THEN
    RAISE EXCEPTION 'STOP: pending days of approval 2801 differ: %', COALESCE(v_actual, '(none)');
  END IF;

  INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
  VALUES (NULL, 'UPDATE_TIMESHEET_ENTRY', 'attendance_adjustment', c_row::text, jsonb_build_object(
    'source', 'manual_sql',
    'fix', c_fix,
    'employee_id', c_employee,
    'work_date', '2026-10-25',
    'object_id', c_object,
    'hours', 8,
    'approval_status_before', 'pending',
    'approval_status_after', 'auto_approved',
    'leave_request_id', c_request,
    'note', 'weekend work approved by request 11098; its work row was removed by ZUP align run 6ec1adb4'));

  UPDATE attendance_adjustments a
     SET approval_status = 'auto_approved',
         updated_at = now(),
         metadata = a.metadata || jsonb_build_object('weekend_request_fix', jsonb_build_object(
           'fix', c_fix,
           'prev_approval_status', a.approval_status,
           'prev_updated_at', to_char(a.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           'leave_request_id', c_request,
           'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
   WHERE a.id = c_row
     AND a.employee_id = c_employee
     AND a.approval_status = 'pending';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'STOP: updated % rows, expected 1', v_count;
  END IF;

  -- Postcondition: nothing pending in approval 2801.
  IF EXISTS (
    SELECT 1 FROM attendance_adjustments x
      JOIN timesheet_approval_employees t ON t.employee_id = x.employee_id AND t.approval_id = c_approval
     WHERE x.approval_status = 'pending'
       AND x.work_date BETWEEN DATE '2026-10-16' AND DATE '2026-10-31'
  ) THEN
    RAISE EXCEPTION 'STOP: approval 2801 still has pending days';
  END IF;
END
$fix$;

SELECT a.id, a.work_date, a.hours_override, a.approval_status,
       a.metadata->'weekend_request_fix'->>'prev_approval_status' AS prev_status,
       COALESCE(a.metadata->>'object_name', '-') AS object
  FROM attendance_adjustments a
 WHERE a.employee_id = 2394 AND a.work_date = DATE '2026-10-25';

SELECT count(*) AS pending_days_2801
  FROM attendance_adjustments x
  JOIN timesheet_approval_employees t ON t.employee_id = x.employee_id AND t.approval_id = 2801
 WHERE x.approval_status = 'pending'
   AND x.work_date BETWEEN DATE '2026-10-16' AND DATE '2026-10-31';

\echo
\echo 'Expected: one row 1146670, 2026-10-25, 8.00, auto_approved, prev_status pending, object "Ofis Polkovaya";'
\echo 'pending_days_2801 = 0. Then type COMMIT; (or ROLLBACK;).'
\echo 'After COMMIT: HR approves "Finansovy otdel" 16-31.10 in the portal.'
