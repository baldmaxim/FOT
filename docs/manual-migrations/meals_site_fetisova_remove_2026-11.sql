-- One-off data fix, not a migration. ASCII on purpose. NO COMMIT in this file.
--
-- "Meals per site" (migration 404) for November 2026: remove the two documents entered on 2026-12-10
-- (17:40 and 17:42 MSK) by user 9f71d860-8728-42fb-a972-0bd7f91230c1, keep a copy in the DB only
-- (table ops_removed_rows, batch below). The user re-enters them after the change of 10.12:
-- days of the brigades on all objects, shares in whole rubles.
--
--   staff_deduction_distributions 1: supervisor 52,  1 brigade,  52 rows (675..726), 397650.00, 1227 days
--   staff_deduction_distributions 2: supervisor 815, 3 brigades, 51 rows (727..777), 325950.00,  983 days
--   staff_deduction_distribution_versions: one per document (revision 1)
--   staff_deduction_files of these rows: none
-- Not touched: audit log entries (history), other deductions.
-- Checked on 10.12: no files, no payroll_document_operations, no "remainder" approvals or exports to 1C
-- for November.
--
-- Any difference from the expected state raises STOP and nothing is applied.
--
-- Run in interactive psql (see DEPLOY.md for DATABASE_URL and PGSSLROOTCERT):
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i /tmp/meals_site_fetisova_remove_2026-11.sql
-- Compare the output with the \echo text at the end, then within 3 minutes type one of:
--   COMMIT;
--   ROLLBACK;
-- After 3 idle minutes the server closes the session and everything is rolled back.
--
-- Undo after COMMIT:
--   docs/rollbacks/meals_site_fetisova_remove_2026-11_rollback.sql

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $fix$
DECLARE
  c_batch    CONSTANT text      := 'meals-site-2026-11-fetisova';
  c_reason   CONSTANT text      := 'Meals per site for November 2026 entered on 2026-12-10, removed on request '
                                   'to re-enter them with whole-ruble shares';
  c_docs     CONSTANT integer[] := ARRAY[1, 2];
  c_month    CONSTANT date      := DATE '2026-11-01';
  v_expected text;
  v_actual   text;
  v_n        integer;
BEGIN
  IF to_regclass('public.ops_removed_rows') IS NULL THEN
    RAISE EXCEPTION 'STOP: table ops_removed_rows is missing';
  END IF;

  PERFORM 1 FROM staff_deduction_distributions WHERE id = ANY (c_docs) FOR UPDATE;
  PERFORM 1 FROM staff_deductions WHERE distribution_id = ANY (c_docs) FOR UPDATE;

  -- 1. The two documents: active, revision 1, one version each, same totals.
  SELECT string_agg(concat_ws('|', d.id, to_char(d.month, 'YYYY-MM-DD'), d.kind_id, d.revision, d.deleted_at IS NULL,
                              d.created_by, v.revision, v.total_amount, v.total_days, v.supervisor_employee_id),
                    ';' ORDER BY d.id, v.revision)
    INTO v_actual
    FROM staff_deduction_distributions d
    LEFT JOIN staff_deduction_distribution_versions v ON v.distribution_id = d.id
   WHERE d.id = ANY (c_docs);
  v_expected := '1|2026-11-01|5|1|t|9f71d860-8728-42fb-a972-0bd7f91230c1|1|397650.00|1227|52;'
             || '2|2026-11-01|5|1|t|9f71d860-8728-42fb-a972-0bd7f91230c1|1|325950.00|983|815';
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'STOP: documents 1/2 changed: %', v_actual;
  END IF;

  -- 2. Their deduction rows: same ids, employees, amounts and days (fingerprint taken on 10.12).
  SELECT string_agg(concat_ws(':', distribution_id, n, total, fp), ';' ORDER BY distribution_id)
    INTO v_actual
    FROM (
      SELECT s.distribution_id, count(*) AS n, sum(s.amount) AS total,
             md5(string_agg(concat_ws('|', s.id, s.employee_id, s.kind_id, to_char(s.month, 'YYYY-MM-DD'), s.amount,
                                      s.distribution_revision, s.worked_days, s.deleted_at IS NULL,
                                      s.operation_id IS NULL), ';' ORDER BY s.id)) AS fp
        FROM staff_deductions s
       WHERE s.distribution_id = ANY (c_docs)
       GROUP BY s.distribution_id
    ) r;
  v_expected := '1:52:397650.00:8cf8b6c7e80125a8ed9a84863444ee6f;'
             || '2:51:325950.00:2ab1a570cbb6e070543d5da33c1a6fde';
  IF v_actual IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'STOP: deduction rows of documents 1/2 changed: %', v_actual;
  END IF;

  -- 3. Nothing hangs on them: no files; November "remainder" of these employees not approved, not taken by 1C.
  SELECT (SELECT count(*) FROM staff_deduction_files f
            JOIN staff_deductions s ON s.id = f.deduction_id
           WHERE s.distribution_id = ANY (c_docs))
       + (SELECT count(*) FROM payroll_remainder_approvals a
           WHERE a.month = c_month
             AND a.employee_id IN (SELECT employee_id FROM staff_deductions WHERE distribution_id = ANY (c_docs)))
       + (SELECT count(*) FROM payroll_remainder_exports x
           WHERE x.month = c_month
             AND x.employee_id IN (SELECT employee_id FROM staff_deductions WHERE distribution_id = ANY (c_docs)))
    INTO v_n;
  IF v_n <> 0 THEN
    RAISE EXCEPTION 'STOP: % files, remainder approvals or 1C exports depend on these rows', v_n;
  END IF;

  IF EXISTS (SELECT 1 FROM ops_removed_rows WHERE batch = c_batch) THEN
    RAISE EXCEPTION 'STOP: batch % is already archived', c_batch;
  END IF;

  -- Archive: full rows as jsonb.
  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'staff_deductions', t.id::text, to_jsonb(t), c_reason
    FROM staff_deductions t WHERE t.distribution_id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 103 THEN RAISE EXCEPTION 'STOP: archived % deduction rows, expected 103', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'staff_deduction_distribution_versions', t.distribution_id || ':' || t.revision, to_jsonb(t), c_reason
    FROM staff_deduction_distribution_versions t WHERE t.distribution_id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: archived % versions, expected 2', v_n; END IF;

  INSERT INTO ops_removed_rows (batch, source_table, source_pk, row_data, reason)
  SELECT c_batch, 'staff_deduction_distributions', t.id::text, to_jsonb(t), c_reason
    FROM staff_deduction_distributions t WHERE t.id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: archived % documents, expected 2', v_n; END IF;

  -- Delete: rows first (they reference the versions and documents with RESTRICT), then versions, then documents.
  DELETE FROM staff_deductions WHERE distribution_id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 103 THEN RAISE EXCEPTION 'STOP: deleted % deduction rows, expected 103', v_n; END IF;

  DELETE FROM staff_deduction_distribution_versions WHERE distribution_id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: deleted % versions, expected 2', v_n; END IF;

  DELETE FROM staff_deduction_distributions WHERE id = ANY (c_docs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 2 THEN RAISE EXCEPTION 'STOP: deleted % documents, expected 2', v_n; END IF;
END
$fix$;

-- CHECK AFTER
SELECT source_table, count(*) AS archived
  FROM ops_removed_rows
 WHERE batch = 'meals-site-2026-11-fetisova'
 GROUP BY source_table
 ORDER BY source_table;

SELECT (SELECT count(*) FROM staff_deduction_distributions WHERE id IN (1, 2)) AS documents,
       (SELECT count(*) FROM staff_deduction_distribution_versions WHERE distribution_id IN (1, 2)) AS versions,
       (SELECT count(*) FROM staff_deductions WHERE distribution_id IN (1, 2)) AS deduction_rows;

\echo ''
\echo 'Expected:'
\echo '  archived: staff_deduction_distribution_versions 2, staff_deduction_distributions 2, staff_deductions 103'
\echo '  documents 0 | versions 0 | deduction_rows 0'
\echo 'If it matches, type COMMIT; otherwise ROLLBACK;'
