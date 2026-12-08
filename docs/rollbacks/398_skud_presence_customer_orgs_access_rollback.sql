-- Откат 398: убрать право «Сотрудники на объектах — Организации заказчиков».
-- Порядок с откатом бэкенда не важен: без строк роли новый бэкенд открывает кнопку только администраторам,
-- прежний — тем, кто правит «Настройки СКУД». Отметки организаций (397) не трогает.

BEGIN;

DELETE FROM role_page_access WHERE page_path = '/skud-presence/customer-orgs';
DELETE FROM access_pages WHERE key = '/skud-presence/customer-orgs';

COMMIT;
