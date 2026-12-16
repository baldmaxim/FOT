-- 422_staff_tab_hiring.sql
-- Личная галочка «Заявки на поиск» (вкладка в «Система → Назначения сотрудников»): сотрудник с любой ролью, например
-- «Офисный сотрудник», подаёт заявки на поиск сотрудников на свой отдел и видит свои заявки — только просмотр доски,
-- без смены роли и без входа в админку (пункт «Заявки на поиск» в личном кабинете). Кандидатов и набор по таким заявкам
-- утверждает начальник отдела заявки, HR или администратор, а не автор с одной галочкой.
--
-- Галочка — строка employee_staff_tab_access с tab = 'hiring': увольнение снимает её общим снимком
-- (employee_lifecycle_revocations, kind = 'staff_tab_access'), «Восстановить» возвращает. Выдаёт только системный
-- администратор без ограничения по компании. История — audit_logs (EMPLOYEE_STAFF_TAB_ACCESS_CHANGED).
-- После миграции галочек нет ни у кого.
--
-- Применять ДО деплоя бэкенда. Идемпотентно.

BEGIN;

ALTER TABLE public.employee_staff_tab_access DROP CONSTRAINT IF EXISTS employee_staff_tab_access_tab_check;
ALTER TABLE public.employee_staff_tab_access
  ADD CONSTRAINT employee_staff_tab_access_tab_check
  CHECK (tab IN ('dormitory', 'deductions', 'onboarding', 'presence', 'hiring'));

COMMIT;
