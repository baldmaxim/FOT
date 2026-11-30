-- One-off data fix, not a migration. ASCII on purpose. NO COMMIT in this file.
--
-- Migration 386: employees.excluded_from_1c - the card is not given to 1C (GET /api/public/v1/employees and
-- staff-month). User decision 30.11.2026: 1C cannot match these cards and lists them as errors.
--
--   employee  card                                        why
--   15745     "Uchet prozhivaniya sotrudnikov"            service login of the housing role (card needed by the portal)
--   2471      "Test rabochego"                            test card (department "test", test login)
--   2521      "Test Nach uch"                             test card (department "test", test login)
--   400-402   "Vladimirov Ilya Vladislavovich (1)/(2)/(3)" duplicate cards (active, in "Uvolennye")
--   1759      "Tovbin Mikhail Samuilovich (2)"            duplicate card (active, in "Uvolennye")
--
-- Nothing else changes: login, "Prozhivanie", timesheet, payroll and Sigur do not read the flag. Employees of
-- "Dekret" are NOT flagged here - the backend drops them by the department rule (employees-1c-exclusion.ts).
--
-- RUN AFTER MIGRATION 386 AND BEFORE THE BACKEND. GET employees reads the flag at once, but the backend builds the
-- staff-month snapshot a minute after start and keeps it in memory: a flag set later reaches staff-month only at the
-- next rebuild of the month (closed part changed, night rebuild or the snapshot gets stale).
--
-- STOP checks (nothing is applied on any difference):
--   * the column of migration 386 exists;
--   * all 7 cards exist with exactly these names and are not fired.
-- A second run is safe: flags already set are reported, not changed.
--
-- Run in interactive psql (see DEPLOY.md for DATABASE_URL and PGSSLROOTCERT):
--   psql -X -v ON_ERROR_STOP=1 "$DATABASE_URL"
--   \i ~/excluded_from_1c_2026-11-30.sql
-- Compare the output with the \echo text at the end, then type one of:
--   COMMIT;
--   ROLLBACK;
-- Rows stay locked until then (idle_in_transaction_session_timeout rolls it back after 3 minutes).
--
-- Undo after COMMIT:
--   UPDATE employees SET excluded_from_1c = false WHERE id IN (15745, 2471, 2521, 400, 401, 402, 1759);

\set ON_ERROR_STOP on

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL idle_in_transaction_session_timeout = '3min';

DO $fix$
DECLARE
  c_ids   CONSTANT integer[] := ARRAY[400, 401, 402, 1759, 2471, 2521, 15745];
  c_names CONSTANT text[] := ARRAY[
    U&'\0412\043B\0430\0434\0438\043C\0438\0440\043E\0432 \0418\043B\044C\044F \0412\043B\0430\0434\0438\0441\043B\0430\0432\043E\0432\0438\0447 (1)',
    U&'\0412\043B\0430\0434\0438\043C\0438\0440\043E\0432 \0418\043B\044C\044F \0412\043B\0430\0434\0438\0441\043B\0430\0432\043E\0432\0438\0447 (2)',
    U&'\0412\043B\0430\0434\0438\043C\0438\0440\043E\0432 \0418\043B\044C\044F \0412\043B\0430\0434\0438\0441\043B\0430\0432\043E\0432\0438\0447 (3)',
    U&'\0422\043E\0432\0431\0438\043D \041C\0438\0445\0430\0438\043B \0421\0430\043C\0443\0438\043B\043E\0432\0438\0447 (2)',
    U&'\0422\0435\0441\0442 \0440\0430\0431\043E\0447\0435\0433\043E',
    U&'\0422\0435\0441\0442 \041D\0430\0447 \0443\0447',
    U&'\0423\0447\0435\0442 \043F\0440\043E\0436\0438\0432\0430\043D\0438\044F \0441\043E\0442\0440\0443\0434\043D\0438\043A\043E\0432'
  ];
  v_count integer;
  v_bad   text;
BEGIN
  SELECT count(*) INTO v_count
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'excluded_from_1c';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'STOP: migration 386 is not applied (column employees.excluded_from_1c is missing)';
  END IF;

  PERFORM 1 FROM employees WHERE id = ANY(c_ids) ORDER BY id FOR UPDATE;

  SELECT string_agg(q.id::text, ', ' ORDER BY q.id) INTO v_bad
    FROM unnest(c_ids, c_names) AS q(id, name)
    LEFT JOIN employees e ON e.id = q.id
   WHERE e.id IS NULL OR e.full_name IS DISTINCT FROM q.name OR e.employment_status = 'fired';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'STOP: cards % are missing, renamed or fired - review before flagging', v_bad;
  END IF;

  UPDATE employees SET excluded_from_1c = true
   WHERE id = ANY(c_ids) AND excluded_from_1c IS DISTINCT FROM true;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RAISE NOTICE 'excluded_from_1c set: % row(s) (0 = already set)', v_count;
END
$fix$;

SELECT id, full_name, employment_status, excluded_from_1c
  FROM employees
 WHERE excluded_from_1c
 ORDER BY id;

\echo 'Expected: exactly 7 rows - employees 400, 401, 402, 1759, 2471, 2521, 15745, excluded_from_1c = t.'
\echo 'If so type COMMIT; otherwise ROLLBACK;'
