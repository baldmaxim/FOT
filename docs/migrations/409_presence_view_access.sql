-- 409_presence_view_access.sql
-- Персональный просмотр «Сотрудники на объектах» (вкладка в «Система → Назначения сотрудников»): галочка и свой
-- список объектов открывают сотруднику экран и его выгрузки только по выбранным объектам, только на просмотр, не
-- меняя роль. Пример: офисный сотрудник видит один ЖК целиком.
--
-- Галочка — строка employee_staff_tab_access с tab = 'presence': увольнение снимает её общим снимком
-- (employee_lifecycle_revocations, kind = 'staff_tab_access'), «Восстановить» возвращает. Список объектов —
-- отдельная таблица employee_presence_objects; это НЕ «место работы» (employee_skud_object_access): табель,
-- корректировки, назначения табельщиц и 1С его не читают. Без галочки список ничего не открывает; архивный объект
-- в доступ не входит, но назначение хранится до его удаления.
--
-- Выдают админ и кадровый админ (правка назначений + экран и «Все объекты» по роли + охват «вся организация»,
-- гарды на маршруте). История — audit_logs (EMPLOYEE_PRESENCE_VIEW_ACCESS_CHANGED). После миграции галочек нет ни
-- у кого.
--
-- created_by — авторская колонка с NULL: ON DELETE SET NULL без DEFAULT (политика 284/285, npm run audit:user-fk).
--
-- Применять ДО деплоя бэкенда. Идемпотентно.

BEGIN;

ALTER TABLE public.employee_staff_tab_access DROP CONSTRAINT IF EXISTS employee_staff_tab_access_tab_check;
ALTER TABLE public.employee_staff_tab_access
  ADD CONSTRAINT employee_staff_tab_access_tab_check
  CHECK (tab IN ('dormitory', 'deductions', 'onboarding', 'presence'));

CREATE TABLE IF NOT EXISTS public.employee_presence_objects (
  employee_id bigint NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  skud_object_id uuid NOT NULL REFERENCES public.skud_objects(id) ON DELETE CASCADE,
  created_by uuid REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, skud_object_id)
);

-- Удаление объекта каскадом снимает назначения: индекс по второй колонке PK.
CREATE INDEX IF NOT EXISTS idx_employee_presence_objects_object
  ON public.employee_presence_objects (skud_object_id);

COMMENT ON TABLE public.employee_presence_objects IS
  'Объекты персонального просмотра «Сотрудники на объектах» (галочка tab = ''presence'' в employee_staff_tab_access). Не место работы: табель и 1С не читают.';

COMMIT;
