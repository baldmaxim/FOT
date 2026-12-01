-- 387: журнал выгрузок «Единый файл для 1С» принимает источник 'hr_fired' (вкладка «Уволенные» в «Табели HR»).
--
-- Зачем (решение 01.12.2026). С 01.09.2026 уволенный в месяце увольнения в общий «Единый 1С» не попадает
-- (firedEligibleSql). Его дни до увольнения выгружаются отдельным файлом с вкладки «Уволенные»; журнал (миграция 308)
-- пишет и эту выгрузку, чтобы сверка «что ушло в 1С» не отличала её от остальных.
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА: без неё выгрузка с вкладки «Уволенные» отвечает 500 (журнал не пишется — файла нет).
-- Прежний бэкенд с ней работает. Повторный запуск безопасен.

BEGIN;

ALTER TABLE public.timesheet_1c_export_log
  DROP CONSTRAINT IF EXISTS timesheet_1c_export_log_source;

ALTER TABLE public.timesheet_1c_export_log
  ADD CONSTRAINT timesheet_1c_export_log_source
  CHECK (source IN ('hr_departments', 'hr_objects', 'hr_fired'));

COMMIT;
