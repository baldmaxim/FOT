-- Undo of docs/manual-migrations/meals_site_fetisova_remove_2026-11.sql
-- ASCII on purpose. NO COMMIT in this file.
--
-- Puts back the 107 rows of batch 'meals-site-2026-11-fetisova' from ops_removed_rows with their original
-- ids and values: documents 1 and 2 of "Meals per site" for November 2026, their versions and 103 deduction
-- rows, and empties the batch. Columns dropped since the fix (object_id/object_name of versions, migration 407)
-- are skipped; columns added since come back as NULL.
-- Refuses to run if the batch is incomplete, any id is taken again, or November meals of these employees
-- were already entered again (the restored rows would double them).
--
-- Run in interactive psql:
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i /tmp/meals_site_fetisova_remove_2026-11_rollback.sql
-- Check the output, then within 3 minutes type COMMIT; or ROLLBACK;
-- After 3 idle minutes the server closes the session and everything is rolled back.

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $undo$
DECLARE
  c_batch  CONSTANT text      := 'meals-site-2026-11-fetisova';
  c_docs   CONSTANT integer[] := ARRAY[1, 2];
  v_actual text;
  v_n      integer;
BEGIN
  PERFORM 1 FROM ops_removed_rows WHERE batch = c_batch FOR UPDATE;

  SELECT string_agg(source_table || ':' || n, ';' ORDER BY source_table)
    INTO v_actual
    FROM (SELECT source_table, count(*) AS n FROM ops_removed_rows
           WHERE batch = c_batch GROUP BY source_table) s;
  IF v_actual IS DISTINCT FROM 'staff_deduction_distribution_versions:2;staff_deduction_distributions:2;'
                               'staff_deductions:103' THEN
    RAISE EXCEPTION 'STOP: batch % is not the 107 archived rows: %', c_batch, v_actual;
  END IF;

  SELECT (SELECT count(*) FROM staff_deduction_distributions WHERE id = ANY (c_docs))
       + (SELECT count(*) FROM staff_deduction_distribution_versions WHERE distribution_id = ANY (c_docs))
       + (SELECT count(*) FROM staff_deductions
           WHERE id IN (SELECT source_pk::integer FROM ops_removed_rows
                         WHERE batch = c_batch AND source_table = 'staff_deductions'))
    INTO v_n;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: % of the ids exist again', v_n;
  END IF;

  SELECT count(*) INTO v_n
    FROM staff_deductions s
   WHERE s.deleted_at IS NULL
     AND s.month = DATE '2026-11-01'
     AND s.kind_id = 5
     AND s.employee_id IN (SELECT (row_data ->> 'employee_id')::integer FROM ops_removed_rows
                            WHERE batch = c_batch AND source_table = 'staff_deductions');
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: % November meals rows of these employees were entered again', v_n;
  END IF;

  INSERT INTO staff_deduction_distributions
  SELECT (jsonb_populate_record(NULL::staff_deduction_distributions, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'staff_deduction_distributions'
   ORDER BY source_pk::integer;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: restored % documents, expected 2', v_n; END IF;

  INSERT INTO staff_deduction_distribution_versions
  SELECT (jsonb_populate_record(NULL::staff_deduction_distribution_versions, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'staff_deduction_distribution_versions'
   ORDER BY source_pk;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: restored % versions, expected 2', v_n; END IF;

  INSERT INTO staff_deductions
  SELECT (jsonb_populate_record(NULL::staff_deductions, row_data)).*
    FROM ops_removed_rows WHERE batch = c_batch AND source_table = 'staff_deductions'
   ORDER BY source_pk::integer;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 103 THEN RAISE EXCEPTION 'STOP: restored % deduction rows, expected 103', v_n; END IF;

  DELETE FROM ops_removed_rows WHERE batch = c_batch;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 107 THEN RAISE EXCEPTION 'STOP: emptied % archive rows, expected 107', v_n; END IF;
END
$undo$;

SELECT (SELECT count(*) FROM staff_deduction_distributions WHERE id IN (1, 2)) AS documents,
       (SELECT count(*) FROM staff_deduction_distribution_versions WHERE distribution_id IN (1, 2)) AS versions,
       (SELECT count(*) FROM staff_deductions WHERE distribution_id IN (1, 2)) AS deduction_rows,
       (SELECT sum(amount) FROM staff_deductions WHERE distribution_id IN (1, 2)) AS total,
       (SELECT count(*) FROM ops_removed_rows WHERE batch = 'meals-site-2026-11-fetisova') AS archive_left;

\echo ''
\echo 'Expected: documents 2 | versions 2 | deduction_rows 103 | total 723600.00 | archive_left 0'
\echo 'If it matches, type COMMIT; otherwise ROLLBACK;'
