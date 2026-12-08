-- 398: «Сотрудники на объектах» — отдельное право на кнопку «Организации заказчиков» (миграция 397).
-- Раньше её открывала правка «Настроек СКУД»; теперь — своя техническая строка в «Ролях», без доступа
-- к «Настройкам СКУД». Сразу — «Администратор» и «Отдел безопасности»; остальным — галочкой в «Ролях».
--
-- ПРИМЕНЯТЬ ДО ДЕПЛОЯ БЭКЕНДА. Прежний бэкенд с ней работает: ключ из access_pages попадает в каталог
-- «Ролей», и сохранение роли в окне до деплоя право не стирает. Повторный запуск безопасен: права ролей
-- вставляются только если строки ещё нет — поменянное потом в «Ролях» не перетирается.

BEGIN;

INSERT INTO access_pages (
  key, label, group_code, group_label, area, surface,
  supports_edit, requires_data_scope, requires_employee_variant,
  sort_order, is_active, is_system
)
VALUES
  ('/skud-presence/customer-orgs', 'Сотрудники на объектах — Организации заказчиков', 'overview', 'Обзор и заявления',
   'admin', 'technical', true, false, false, 42, true, true)
ON CONFLICT (key) DO UPDATE SET
  label         = EXCLUDED.label,
  group_code    = EXCLUDED.group_code,
  group_label   = EXCLUDED.group_label,
  area          = EXCLUDED.area,
  surface       = EXCLUDED.surface,
  supports_edit = EXCLUDED.supports_edit,
  sort_order    = EXCLUDED.sort_order,
  is_active     = EXCLUDED.is_active;

INSERT INTO role_page_access (role_code, page_path, can_view, can_edit)
VALUES
  ('admin',    '/skud-presence/customer-orgs', true, true),
  ('security', '/skud-presence/customer-orgs', true, true)
ON CONFLICT (role_code, page_path) DO NOTHING;

COMMIT;
