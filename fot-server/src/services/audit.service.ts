import { execute, query, queryOne } from '../config/postgres.js';
import type { Request } from 'express';
import type { PoolClient } from 'pg';

export const AUDIT_ACTIONS = {
  // Auth
  LOGIN: 'LOGIN',
  LOGOUT: 'LOGOUT',
  LOGIN_FAILED: 'LOGIN_FAILED',
  PASSWORD_RESET_REQUESTED: 'PASSWORD_RESET_REQUESTED',
  PASSWORD_RESET_COMPLETED: 'PASSWORD_RESET_COMPLETED',
  PASSWORD_RESET_LINK_GENERATED_BY_ADMIN: 'PASSWORD_RESET_LINK_GENERATED_BY_ADMIN',
  // 2FA
  '2FA_ENABLED': '2FA_ENABLED',
  '2FA_DISABLED': '2FA_DISABLED',
  '2FA_VERIFIED': '2FA_VERIFIED',
  '2FA_FAILED': '2FA_FAILED',
  // Admin — users
  USER_APPROVED: 'USER_APPROVED',
  USER_REJECTED: 'USER_REJECTED',
  USER_DELETED: 'USER_DELETED',
  // Чёрный список (миграция 273)
  BLACKLIST_ADDED: 'BLACKLIST_ADDED',
  BLACKLIST_REMOVED: 'BLACKLIST_REMOVED',
  BLACKLIST_ENFORCED: 'BLACKLIST_ENFORCED',
  BLACKLIST_BLOCKED_ATTEMPT: 'BLACKLIST_BLOCKED_ATTEMPT',
  // Служебные записки к записи ЧС (миграция 274)
  BLACKLIST_MEMO_ADDED: 'BLACKLIST_MEMO_ADDED',
  BLACKLIST_MEMO_REMOVED: 'BLACKLIST_MEMO_REMOVED',
  EMAIL_CONFIRMED: 'EMAIL_CONFIRMED',
  EMAIL_CHANGED: 'EMAIL_CHANGED',
  POSITION_CHANGED: 'POSITION_CHANGED',
  ROLE_CHANGED: 'ROLE_CHANGED',
  CHAT_INBOUND_MODE_CHANGED: 'CHAT_INBOUND_MODE_CHANGED',
  ORG_ASSIGNED: 'ORG_ASSIGNED',
  NAME_CHANGED: 'NAME_CHANGED',
  USER_DEPARTMENT_ACCESS_CHANGED: 'USER_DEPARTMENT_ACCESS_CHANGED',
  USER_COMPANY_ACCESS_CHANGED: 'USER_COMPANY_ACCESS_CHANGED',
  USER_EMPLOYEE_ACCESS_CHANGED: 'USER_EMPLOYEE_ACCESS_CHANGED',
  EMPLOYEE_SKUD_OBJECT_ACCESS_CHANGED: 'EMPLOYEE_SKUD_OBJECT_ACCESS_CHANGED',
  EMPLOYEE_OBJECT_ATTRIBUTION_CHANGED: 'EMPLOYEE_OBJECT_ATTRIBUTION_CHANGED',
  USER_SITE_SUPERVISOR_CHANGED: 'USER_SITE_SUPERVISOR_CHANGED',
  DEPARTMENT_OBJECT_ASSIGNMENT_CHANGED: 'DEPARTMENT_OBJECT_ASSIGNMENT_CHANGED',
  EMPLOYEE_OBJECT_ASSIGNMENT_CHANGED: 'EMPLOYEE_OBJECT_ASSIGNMENT_CHANGED',
  // «Офис» из окна «Режим табелирования» (миграция 291): лично или через отдел.
  TIMESHEET_OFFICE_UPDATED: 'TIMESHEET_OFFICE_UPDATED',
  // Объект табелирования (миграция 288).
  TIMESHEET_OBJECT_AUTO_ASSIGNED: 'TIMESHEET_OBJECT_AUTO_ASSIGNED',
  TIMESHEET_OBJECT_MONTH_FROZEN: 'TIMESHEET_OBJECT_MONTH_FROZEN',
  TIMESHEET_OBJECT_ACTIVATED: 'TIMESHEET_OBJECT_ACTIVATED',
  TIMESHEET_VERSION_OBJECTS_REBUILT: 'TIMESHEET_VERSION_OBJECTS_REBUILT',
  // Редакция подачи без уволенных в месяце периода (разовая пересборка, с 01.09.2026).
  TIMESHEET_VERSION_FIRED_REMOVED: 'TIMESHEET_VERSION_FIRED_REMOVED',
  // Сотрудник перенесён между редакциями закрытых подач после ручной правки назначений.
  TIMESHEET_VERSION_EMPLOYEES_MOVED: 'TIMESHEET_VERSION_EMPLOYEES_MOVED',
  // Табели уволенных отправлены в 1С по API (режим «Уволенные» в «Табель», миграция 415).
  TIMESHEET_DISMISSAL_1C_SENT: 'TIMESHEET_DISMISSAL_1C_SENT',
  USER_TIMEKEEPER_OBJECT_ACCESS_CHANGED: 'USER_TIMEKEEPER_OBJECT_ACCESS_CHANGED',
  USER_TIMEKEEPER_FOLDER_ACCESS_CHANGED: 'USER_TIMEKEEPER_FOLDER_ACCESS_CHANGED',
  // Admin — organizations
  ORG_CREATED: 'ORG_CREATED',
  ORG_UPDATED: 'ORG_UPDATED',
  ORG_DELETED: 'ORG_DELETED',
  // Employees
  VIEW_EMPLOYEES: 'VIEW_EMPLOYEES',
  EXPORT_EMPLOYEES: 'EXPORT_EMPLOYEES',
  EXPORT_EMPLOYEES_VIEW: 'EXPORT_EMPLOYEES_VIEW',
  UPDATE_STAFF_COMMENT: 'UPDATE_STAFF_COMMENT',
  CREATE_EMPLOYEE: 'CREATE_EMPLOYEE',
  UPDATE_EMPLOYEE: 'UPDATE_EMPLOYEE',
  DELETE_EMPLOYEE: 'DELETE_EMPLOYEE',
  DELETE_ALL_EMPLOYEES: 'DELETE_ALL_EMPLOYEES',
  // HR-профили («Реквизиты», сканы, ЗУП)
  HR_PROFILE_CREATE: 'HR_PROFILE_CREATE',
  HR_PROFILE_UPDATE: 'HR_PROFILE_UPDATE',
  HR_PROFILE_VIEW_SENSITIVE: 'HR_PROFILE_VIEW_SENSITIVE',
  HR_FILE_UPLOAD: 'HR_FILE_UPLOAD',
  HR_FILE_VIEW: 'HR_FILE_VIEW',
  HR_FILE_DOWNLOAD: 'HR_FILE_DOWNLOAD',
  HR_FILE_DELETE: 'HR_FILE_DELETE',
  HR_OCR_RUN: 'HR_OCR_RUN',
  HR_OCR_APPLY: 'HR_OCR_APPLY',
  HR_OCR_DISMISS: 'HR_OCR_DISMISS',
  HR_ZUP_TOGGLE: 'HR_ZUP_TOGGLE',
  HR_ZUP_EXPORT: 'HR_ZUP_EXPORT',
  HR_DRAFT_COMMIT: 'HR_DRAFT_COMMIT',
  HR_ATTACH_EXISTING: 'HR_ATTACH_EXISTING',
  HR_STAGING_LINK: 'HR_STAGING_LINK',
  ARCHIVE_EMPLOYEE: 'ARCHIVE_EMPLOYEE',
  RESTORE_EMPLOYEE: 'RESTORE_EMPLOYEE',
  FIRE_EMPLOYEE: 'FIRE_EMPLOYEE',
  FIRE_EMPLOYEE_SCHEDULED: 'FIRE_EMPLOYEE_SCHEDULED',
  FIRE_EMPLOYEE_APPLIED: 'FIRE_EMPLOYEE_APPLIED',
  CANCEL_EMPLOYEE_DISMISSAL: 'CANCEL_EMPLOYEE_DISMISSAL',
  REHIRE_EMPLOYEE: 'REHIRE_EMPLOYEE',
  /** «Перевести в неактивные» (миграция 381): ручная метка, вход закрыт. */
  EMPLOYEE_DEACTIVATED: 'EMPLOYEE_DEACTIVATED',
  /** «Вернуть в активные» (миграция 381): ручная метка снята. */
  EMPLOYEE_REACTIVATED: 'EMPLOYEE_REACTIVATED',
  /** Sigur отдал уволенного в рабочем отделе: синк только фиксирует, реактивации нет. */
  SIGUR_SYNC_FIRED_MISMATCH: 'SIGUR_SYNC_FIRED_MISMATCH',
  /** Смена карточки Sigur у одного человека: привязка перенесена без создания дубля. */
  SIGUR_SYNC_CARD_REBIND: 'SIGUR_SYNC_CARD_REBIND',
  /** Точечный синк карточки не завёл сотрудника (тёзка в БД) — решит плановый синк. */
  SIGUR_QUICK_SYNC_SKIPPED: 'SIGUR_QUICK_SYNC_SKIPPED',
  /** Слияние дубля, порождённого сменой карточки Sigur (скрипт merge-sigur-rebound-duplicates). */
  MERGE_SIGUR_REBOUND_DUPLICATE: 'MERGE_SIGUR_REBOUND_DUPLICATE',
  /** Разбор увольнений, откаченных синком (скрипт fix-sync-reverted-dismissals). */
  FIX_SYNC_REVERTED_DISMISSAL: 'FIX_SYNC_REVERTED_DISMISSAL',
  RECONCILE_EMPLOYEE_REHIRE: 'RECONCILE_EMPLOYEE_REHIRE',
  MOVE_EMPLOYEE_DEPARTMENT: 'MOVE_EMPLOYEE_DEPARTMENT',
  /** Назначение графика сотрудника: назначен, даты исправлены, запись удалена, снят — было → стало. */
  EMPLOYEE_SCHEDULE_CHANGED: 'EMPLOYEE_SCHEDULE_CHANGED',
  IMPORT_EMPLOYEES: 'IMPORT_EMPLOYEES',
  ENRICH_EMPLOYEES: 'ENRICH_EMPLOYEES',
  ENRICH_EMPLOYEES_CONTACTS: 'ENRICH_EMPLOYEES_CONTACTS',
  // Structure
  CREATE_ORG_DEPARTMENT: 'CREATE_ORG_DEPARTMENT',
  UPDATE_ORG_DEPARTMENT: 'UPDATE_ORG_DEPARTMENT',
  DELETE_ORG_DEPARTMENT: 'DELETE_ORG_DEPARTMENT',
  MOVE_ORG_DEPARTMENT_BATCH: 'MOVE_ORG_DEPARTMENT_BATCH',
  DELETE_ORG_DEPARTMENT_RECURSIVE: 'DELETE_ORG_DEPARTMENT_RECURSIVE',
  CLEAR_STRUCTURE: 'CLEAR_STRUCTURE',
  // Timesheet
  VIEW_TIMESHEET: 'VIEW_TIMESHEET',
  CREATE_TIMESHEET_ENTRY: 'CREATE_TIMESHEET_ENTRY',
  UPDATE_TIMESHEET_ENTRY: 'UPDATE_TIMESHEET_ENTRY',
  DELETE_TIMESHEET_ENTRY: 'DELETE_TIMESHEET_ENTRY',
  UPDATE_LEAVE_REQUEST_REASON: 'UPDATE_LEAVE_REQUEST_REASON',
  UPDATE_LEAVE_REQUEST_CORRECTION_HOURS: 'UPDATE_LEAVE_REQUEST_CORRECTION_HOURS',
  UPDATE_LEAVE_REQUEST_TYPE: 'UPDATE_LEAVE_REQUEST_TYPE',
  TIMESHEET_REFRESH: 'TIMESHEET_REFRESH',
  IMPORT_TIMESHEET: 'IMPORT_TIMESHEET',
  TIMESHEET_APPROVAL_SUBMITTED: 'TIMESHEET_APPROVAL_SUBMITTED',
  TIMESHEET_APPROVAL_ROSTER_REBUILT: 'TIMESHEET_APPROVAL_ROSTER_REBUILT',
  TIMESHEET_APPROVAL_APPROVED: 'TIMESHEET_APPROVAL_APPROVED',
  TIMESHEET_APPROVAL_REJECTED: 'TIMESHEET_APPROVAL_REJECTED',
  TIMESHEET_APPROVAL_RETURNED_TO_REWORK: 'TIMESHEET_APPROVAL_RETURNED_TO_REWORK',
  TIMESHEET_APPROVAL_RECALLED: 'TIMESHEET_APPROVAL_RECALLED',
  TIMESHEET_APPROVAL_OPENED: 'TIMESHEET_APPROVAL_OPENED',
  TIMESHEET_APPROVAL_CLOSED: 'TIMESHEET_APPROVAL_CLOSED',
  TIMESHEET_APPROVAL_ATTACHMENT_UPLOADED: 'TIMESHEET_APPROVAL_ATTACHMENT_UPLOADED',
  TIMESHEET_APPROVAL_ATTACHMENT_DELETED: 'TIMESHEET_APPROVAL_ATTACHMENT_DELETED',
  // «Файлы дня» в окне дня табеля (кадровый админ): файл приложен / удалён.
  TIMESHEET_DAY_FILE_UPLOADED: 'TIMESHEET_DAY_FILE_UPLOADED',
  TIMESHEET_DAY_FILE_DELETED: 'TIMESHEET_DAY_FILE_DELETED',
  // Файл корректировки на выделенные дни («Приложить файл» режима корректировок) / убран со всех дней.
  TIMESHEET_CORRECTION_FILE_ATTACHED: 'TIMESHEET_CORRECTION_FILE_ATTACHED',
  TIMESHEET_CORRECTION_FILE_DELETED: 'TIMESHEET_CORRECTION_FILE_DELETED',
  // Файлы шаблона графика работы (миграция 376): файл приложен / удалён.
  WORK_SCHEDULE_FILE_UPLOADED: 'WORK_SCHEDULE_FILE_UPLOADED',
  WORK_SCHEDULE_FILE_DELETED: 'WORK_SCHEDULE_FILE_DELETED',
  // Шаблон графика работы: создан / изменён (было → стало по изменённым полям) / в архив.
  WORK_SCHEDULE_CREATED: 'WORK_SCHEDULE_CREATED',
  WORK_SCHEDULE_UPDATED: 'WORK_SCHEDULE_UPDATED',
  WORK_SCHEDULE_ARCHIVED: 'WORK_SCHEDULE_ARCHIVED',
  CORRECTION_APPROVAL_SETTINGS_CHANGED: 'CORRECTION_APPROVAL_SETTINGS_CHANGED',
  EXCLUDE_FROM_TIMESHEET: 'EXCLUDE_FROM_TIMESHEET',
  UPDATE_TRANSFER: 'UPDATE_TRANSFER',
  REVERT_TRANSFER_LOCAL_ONLY: 'REVERT_TRANSFER_LOCAL_ONLY',
  // Запись «Перевод/Должность» удалена из «Истории» карточки (закрытая — без отката перевода).
  DELETE_EMPLOYEE_ASSIGNMENT: 'DELETE_EMPLOYEE_ASSIGNMENT',
  UPDATE_EXCLUSION: 'UPDATE_EXCLUSION',
  REVERT_EXCLUSION: 'REVERT_EXCLUSION',
  // SKUD
  VIEW_SKUD: 'VIEW_SKUD',
  IMPORT_SKUD: 'IMPORT_SKUD',
  CLEAR_SKUD: 'CLEAR_SKUD',
  CLEAN_SKUD_DUPLICATES: 'CLEAN_SKUD_DUPLICATES',
  // Тип зоны точки доступа (миграция 305): смена с датой начала и пересборка после неё.
  SKUD_ACCESS_POINT_ZONE_CHANGED: 'SKUD_ACCESS_POINT_ZONE_CHANGED',
  SKUD_ACCESS_POINT_ZONE_RECONCILED: 'SKUD_ACCESS_POINT_ZONE_RECONCILED',
  // «Организации заказчиков» на экране «Сотрудники на объектах» (миграция 397).
  SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED: 'SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED',
  // Sigur
  SYNC_SIGUR: 'SYNC_SIGUR',
  SYNC_SIGUR_EMPLOYEE: 'SYNC_SIGUR_EMPLOYEE',
  MATCH_EMPLOYEES: 'MATCH_EMPLOYEES',
  // Salary
  VIEW_SALARY: 'VIEW_SALARY',
  UPDATE_SALARY: 'UPDATE_SALARY',
  ENRICH_SALARY: 'ENRICH_SALARY',
  ENRICH_SALARY_HISTORY: 'ENRICH_SALARY_HISTORY',
  // Public Data API
  DATA_API_KEY_CREATED: 'DATA_API_KEY_CREATED',
  DATA_API_KEY_UPDATED: 'DATA_API_KEY_UPDATED',
  DATA_API_KEY_REVOKED: 'DATA_API_KEY_REVOKED',
  DATA_API_KEY_DELETED: 'DATA_API_KEY_DELETED',
  DATA_API_KEY_TABLES_UPDATED: 'DATA_API_KEY_TABLES_UPDATED',
  // Чтение учёток портала ключом auth (миграция 410): начало обхода, снимок id и отказы. Не удаляется вместе с ключом.
  DATA_API_PORTAL_ACCOUNTS_READ: 'DATA_API_PORTAL_ACCOUNTS_READ',
  // Проверка пароля учётки для единого входа (миграция 412): результат и причина, без пароля.
  DATA_API_PORTAL_PASSWORD_CHECK: 'DATA_API_PORTAL_PASSWORD_CHECK',
  // Проверки newdb.net (РКЛ / патент)
  NEWDB_SETTINGS_UPDATED: 'NEWDB_SETTINGS_UPDATED',
  NEWDB_CHECK_RUN: 'NEWDB_CHECK_RUN',
  // Direct reports (псевдо-ячейка руководителя)
  DIRECT_REPORT_ASSIGN: 'DIRECT_REPORT_ASSIGN',
  DIRECT_REPORT_UNASSIGN: 'DIRECT_REPORT_UNASSIGN',
  // Ответственные за согласование выходных
  WEEKEND_APPROVAL_TARGETS_SET: 'WEEKEND_APPROVAL_TARGETS_SET',
  // Подрядчики
  CONTRACTOR_ORG_ACCESS_CHANGED: 'CONTRACTOR_ORG_ACCESS_CHANGED',
  CONTRACTOR_PASSES_ISSUED: 'CONTRACTOR_PASSES_ISSUED',
  CONTRACTOR_SUBMISSION_SUBMITTED: 'CONTRACTOR_SUBMISSION_SUBMITTED',
  CONTRACTOR_SUBMISSION_APPROVED: 'CONTRACTOR_SUBMISSION_APPROVED',
  CONTRACTOR_SUBMISSION_REJECTED: 'CONTRACTOR_SUBMISSION_REJECTED',
  CONTRACTOR_POOL_SETTINGS_CHANGED: 'CONTRACTOR_POOL_SETTINGS_CHANGED',
  CONTRACTOR_POOL_PASSES_ADDED: 'CONTRACTOR_POOL_PASSES_ADDED',
  CONTRACTOR_POOL_PASSES_ASSIGNED: 'CONTRACTOR_POOL_PASSES_ASSIGNED',
  CONTRACTOR_POOL_PASSES_DELETED: 'CONTRACTOR_POOL_PASSES_DELETED',
  CONTRACTOR_PASS_HOLDER_CHANGED: 'CONTRACTOR_PASS_HOLDER_CHANGED',
  // Исправление опечатки в ФИО держателя из «Мониторинга» (пропуск + кадры + Sigur).
  CONTRACTOR_PASS_HOLDER_RENAMED: 'CONTRACTOR_PASS_HOLDER_RENAMED',
  // Ночная синхронизация «Срока» пропуска с фактическим сроком привязки карты в Sigur.
  CONTRACTOR_PASS_EXPIRY_SYNCED: 'CONTRACTOR_PASS_EXPIRY_SYNCED',
  CONTRACTOR_PASS_DOCUMENTS_UPDATED: 'CONTRACTOR_PASS_DOCUMENTS_UPDATED',
  // Выгрузка документов держателей пропусков подрядчика в Excel («Мониторинг»): подрядчик и число строк.
  CONTRACTOR_DOCUMENTS_EXPORTED: 'CONTRACTOR_DOCUMENTS_EXPORTED',
  CONTRACTOR_PASS_ACCESS_POINTS_ADDED: 'CONTRACTOR_PASS_ACCESS_POINTS_ADDED',
  CONTRACTOR_SUBMISSION_PASS_DECIDED: 'CONTRACTOR_SUBMISSION_PASS_DECIDED',
  CONTRACTOR_PASS_REVOKED: 'CONTRACTOR_PASS_REVOKED',
  CONTRACTOR_DOCUMENT_UPLOADED: 'CONTRACTOR_DOCUMENT_UPLOADED',
  CONTRACTOR_DOCUMENT_DELETED: 'CONTRACTOR_DOCUMENT_DELETED',
  CONTRACTOR_INDUCTION_CHANGED: 'CONTRACTOR_INDUCTION_CHANGED',
  // Обучение по ОТ в реестре подрядчиков (даты видов обучения, архивирование записи).
  // Отдельно от CONTRACTOR_INDUCTION_CHANGED — тот занят пер-пропускным флагом инструктажа.
  CONTRACTOR_OT_TRAINING_CHANGED: 'CONTRACTOR_OT_TRAINING_CHANGED',
  CONTRACTOR_OT_PERSON_ARCHIVED: 'CONTRACTOR_OT_PERSON_ARCHIVED',
  // Вводный инструктаж своих сотрудников (вкладка «Управление кадрами»)
  EMPLOYEE_INDUCTION_CHANGED: 'EMPLOYEE_INDUCTION_CHANGED',
  // МТС «Мобильные сотрудники»
  MTS_CONNECTION_UPDATED: 'MTS_CONNECTION_UPDATED',
  MTS_MAPPING_UPDATED: 'MTS_MAPPING_UPDATED',
  MTS_HISTORY_VIEWED: 'MTS_HISTORY_VIEWED',
  MTS_LOCATION_REQUESTED: 'MTS_LOCATION_REQUESTED',
  MTS_TASK_CREATED: 'MTS_TASK_CREATED',
  MTS_TASK_VIEWED: 'MTS_TASK_VIEWED',
  MTS_MAPPING_AUTO_LINKED: 'MTS_MAPPING_AUTO_LINKED',
  MTS_GEOFENCE_CREATED: 'MTS_GEOFENCE_CREATED',
  MTS_GEOFENCE_UPDATED: 'MTS_GEOFENCE_UPDATED',
  MTS_GEOFENCE_DELETED: 'MTS_GEOFENCE_DELETED',
  MTS_GEOFENCE_ASSIGNED: 'MTS_GEOFENCE_ASSIGNED',
  MTS_GEOFENCE_OBJECTS_SET: 'MTS_GEOFENCE_OBJECTS_SET',
  // МТС «Бизнес» (детализация звонков)
  MTS_BUSINESS_ACCOUNT_CREATED: 'MTS_BUSINESS_ACCOUNT_CREATED',
  MTS_BUSINESS_ACCOUNT_UPDATED: 'MTS_BUSINESS_ACCOUNT_UPDATED',
  MTS_BUSINESS_ACCOUNT_DELETED: 'MTS_BUSINESS_ACCOUNT_DELETED',
  MTS_BUSINESS_DETALIZATION_ORDERED: 'MTS_BUSINESS_DETALIZATION_ORDERED',
  MTS_BUSINESS_DETALIZATION_UPLOADED: 'MTS_BUSINESS_DETALIZATION_UPLOADED',
  MTS_BUSINESS_DETALIZATION_INGESTED: 'MTS_BUSINESS_DETALIZATION_INGESTED',
  MTS_BUSINESS_DETALIZATION_FETCHED_SYNC: 'MTS_BUSINESS_DETALIZATION_FETCHED_SYNC',
  MTS_BUSINESS_DETALIZATION_CLEARED: 'MTS_BUSINESS_DETALIZATION_CLEARED',
  MTS_BUSINESS_NUMBER_MAP_UPDATED: 'MTS_BUSINESS_NUMBER_MAP_UPDATED',
  MTS_BUSINESS_PHONEBOOK_HIDDEN_SET: 'MTS_BUSINESS_PHONEBOOK_HIDDEN_SET',
  MTS_BUSINESS_METRICS_REFRESHED: 'MTS_BUSINESS_METRICS_REFRESHED',
  MTS_BUSINESS_SERVICE_ADD_REQUESTED: 'MTS_BUSINESS_SERVICE_ADD_REQUESTED',
  MTS_BUSINESS_SERVICE_REMOVE_REQUESTED: 'MTS_BUSINESS_SERVICE_REMOVE_REQUESTED',
  MTS_BUSINESS_BLOCK_ADD_REQUESTED: 'MTS_BUSINESS_BLOCK_ADD_REQUESTED',
  MTS_BUSINESS_BLOCK_REMOVE_REQUESTED: 'MTS_BUSINESS_BLOCK_REMOVE_REQUESTED',
  MTS_BUSINESS_BUDGET_RULE_ADD_REQUESTED: 'MTS_BUSINESS_BUDGET_RULE_ADD_REQUESTED',
  MTS_BUSINESS_BUDGET_RULE_REMOVE_REQUESTED: 'MTS_BUSINESS_BUDGET_RULE_REMOVE_REQUESTED',
  MTS_BUSINESS_REFRESH_ALL_STARTED: 'MTS_BUSINESS_REFRESH_ALL_STARTED',
  MTS_BUSINESS_REFRESH_ALL_SCHEDULE_UPDATED: 'MTS_BUSINESS_REFRESH_ALL_SCHEDULE_UPDATED',
  MTS_BUSINESS_DETALIZATION_UPLOADS_CLEARED: 'MTS_BUSINESS_DETALIZATION_UPLOADS_CLEARED',
  MTS_BUSINESS_TARIFF_CHANGE_REQUESTED: 'MTS_BUSINESS_TARIFF_CHANGE_REQUESTED',
  MTS_BUSINESS_FORWARDING_SET_REQUESTED: 'MTS_BUSINESS_FORWARDING_SET_REQUESTED',
  MTS_BUSINESS_FORWARDING_REMOVE_REQUESTED: 'MTS_BUSINESS_FORWARDING_REMOVE_REQUESTED',
  MTS_BUSINESS_PERSONAL_DATA_SUBMITTED: 'MTS_BUSINESS_PERSONAL_DATA_SUBMITTED',
  MTS_BUSINESS_PERSONAL_DATA_DELETE_REQUESTED: 'MTS_BUSINESS_PERSONAL_DATA_DELETE_REQUESTED',
  // KPI закрытия КС-2 (объекты строительства)
  OBJECT_KPI_CONTRACT_SAVED: 'OBJECT_KPI_CONTRACT_SAVED',
  OBJECT_KPI_ADDENDUM_SAVED: 'OBJECT_KPI_ADDENDUM_SAVED',
  OBJECT_KPI_KS2_SAVED: 'OBJECT_KPI_KS2_SAVED',
  OBJECT_KPI_KS6_SAVED: 'OBJECT_KPI_KS6_SAVED',
  OBJECT_KPI_PLAN_FIXED: 'OBJECT_KPI_PLAN_FIXED',
  OBJECT_KPI_PLAN_REVISED: 'OBJECT_KPI_PLAN_REVISED',
  OBJECT_KPI_ASSIGNMENT_CHANGED: 'OBJECT_KPI_ASSIGNMENT_CHANGED',
  OBJECT_KPI_GLOBAL_ROLE_CHANGED: 'OBJECT_KPI_GLOBAL_ROLE_CHANGED',
  // Зарплата: условия оплаты (категория, «по графику» / «по часам», сумма).
  // Кадровое основание, а не секрет — суммы пишем в details.
  PAYROLL_TERMS_ASSIGNED: 'PAYROLL_TERMS_ASSIGNED',
  PAYROLL_TERMS_BULK_ASSIGNED: 'PAYROLL_TERMS_BULK_ASSIGNED',
  // Блок «Пересчёт» (миграция 348): нажали «Доплачено» — закрытые записи и сумма, посчитанная сервером.
  PAYROLL_TERMS_RECALC_SETTLED: 'PAYROLL_TERMS_RECALC_SETTLED',
  // Перевод «отдел → бригада» закрыл оклад днём перед переводом (миграция 384): строки условий, срок было → стало.
  PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER: 'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
  // Правка или отмена такого перевода вернула оклад (restored) или не смогла — строку правили руками (skipped).
  PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO: 'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO',
  // Справочник видов удержаний (миграция 299): добавленный, переименованный (было → стало), удалённый вид.
  PAYROLL_DEDUCTION_KIND_ADDED: 'PAYROLL_DEDUCTION_KIND_ADDED',
  PAYROLL_DEDUCTION_KIND_RENAMED: 'PAYROLL_DEDUCTION_KIND_RENAMED',
  PAYROLL_DEDUCTION_KIND_DELETED: 'PAYROLL_DEDUCTION_KIND_DELETED',
  // Вид удержания изменён во вкладке кадров «Удержания» (миграция 318): название и сумма по умолчанию, было → стало.
  PAYROLL_DEDUCTION_KIND_UPDATED: 'PAYROLL_DEDUCTION_KIND_UPDATED',
  // Подвиды видов удержаний (миграция 321): добавлен, изменён (название и сумма, было → стало), удалён.
  PAYROLL_DEDUCTION_SUBKIND_ADDED: 'PAYROLL_DEDUCTION_SUBKIND_ADDED',
  PAYROLL_DEDUCTION_SUBKIND_UPDATED: 'PAYROLL_DEDUCTION_SUBKIND_UPDATED',
  PAYROLL_DEDUCTION_SUBKIND_DELETED: 'PAYROLL_DEDUCTION_SUBKIND_DELETED',
  // Основания разовой доплаты (миграция 340): добавлено, переименовано (было → стало, сколько доплат), удалено.
  PAYROLL_SUPPLEMENT_REASON_ADDED: 'PAYROLL_SUPPLEMENT_REASON_ADDED',
  PAYROLL_SUPPLEMENT_REASON_RENAMED: 'PAYROLL_SUPPLEMENT_REASON_RENAMED',
  PAYROLL_SUPPLEMENT_REASON_DELETED: 'PAYROLL_SUPPLEMENT_REASON_DELETED',
  // Расчётный лист в ЛК: выбран месяц «В личном кабинете» (окно «Расчётные листы», employee_payslip_months), from → to.
  PAYROLL_PAYSLIP_VISIBLE_MONTH_CHANGED: 'PAYROLL_PAYSLIP_VISIBLE_MONTH_CHANGED',
  // Доступ к расчётному листу в ЛК из окна «Расчётные листы»: галочка сотрудника и «Всем сотрудникам».
  PAYROLL_PAYSLIP_ACCESS_GRANTED: 'PAYROLL_PAYSLIP_ACCESS_GRANTED',
  PAYROLL_PAYSLIP_ACCESS_REVOKED: 'PAYROLL_PAYSLIP_ACCESS_REVOKED',
  PAYROLL_PAYSLIP_ACCESS_ALL_CHANGED: 'PAYROLL_PAYSLIP_ACCESS_ALL_CHANGED',
  // «Доступ в ЛК — отделу»: сотрудники подразделения расчётного месяца, кому изменилось (employee_ids).
  PAYROLL_PAYSLIP_ACCESS_DEPARTMENT_CHANGED: 'PAYROLL_PAYSLIP_ACCESS_DEPARTMENT_CHANGED',
  // Справочник ставок (миграция 306): название и значение, правка — было → стало.
  PAYROLL_RATE_ADDED: 'PAYROLL_RATE_ADDED',
  PAYROLL_RATE_UPDATED: 'PAYROLL_RATE_UPDATED',
  PAYROLL_RATE_DELETED: 'PAYROLL_RATE_DELETED',
  // Ведомость выплаты из 1С (миграция 328): документ, действие (new / replace / enrich / relink), ревизия, число строк.
  PAYROLL_1C_PAYOUTS_IMPORTED: 'PAYROLL_1C_PAYOUTS_IMPORTED',
  // Правка ведомости в «Ведомостях 1С» (миграция 388): документ, строка, что изменилось (было → стало), ревизия.
  PAYROLL_1C_PAYOUT_EDITED: 'PAYROLL_1C_PAYOUT_EDITED',
  // Правка реестра ФСС в «Справочнике» (миграция 411): реестр, строка, что изменилось (галочка, суммы, копия), ревизия.
  PAYROLL_FSS_EDITED: 'PAYROLL_FSS_EDITED',
  // «К выплате» на «Расчётах» (миграция 391): месяц, отмеченные сотрудники и суммы; снятие — месяц и сотрудники.
  PAYROLL_REMAINDER_APPROVED: 'PAYROLL_REMAINDER_APPROVED',
  // Взаиморасчёты (миграция 416): закрепление месяца, перерасчёт (проведён / учтён в 1С / не учитывать), зачёт выплаты,
  // месяц выплаты долга, перенос минуса, отмена действия — сотрудник, месяц, суммы, операция.
  PAYROLL_MONTH_FIXED: 'PAYROLL_MONTH_FIXED',
  PAYROLL_RECALC_POSTED: 'PAYROLL_RECALC_POSTED',
  PAYROLL_RECALC_ACKNOWLEDGED: 'PAYROLL_RECALC_ACKNOWLEDGED',
  PAYROLL_RECALC_DISMISSED: 'PAYROLL_RECALC_DISMISSED',
  PAYROLL_PAYOUT_ALLOCATED: 'PAYROLL_PAYOUT_ALLOCATED',
  PAYROLL_POSITION_REASSIGNED: 'PAYROLL_POSITION_REASSIGNED',
  PAYROLL_CARRY_CHANGED: 'PAYROLL_CARRY_CHANGED',
  PAYROLL_SETTLEMENT_REVERSED: 'PAYROLL_SETTLEMENT_REVERSED',
  PAYROLL_REMAINDER_APPROVAL_REVOKED: 'PAYROLL_REMAINDER_APPROVAL_REVOKED',
  // «Блокировка премии» (миграция 420): блок добавлен («Справочник» — строка, «Расчёты» — месяц и сотрудники), изменён
  // («было → стало»), удалён.
  PAYROLL_REMAINDER_BLOCK_ADDED: 'PAYROLL_REMAINDER_BLOCK_ADDED',
  PAYROLL_REMAINDER_BLOCK_UPDATED: 'PAYROLL_REMAINDER_BLOCK_UPDATED',
  PAYROLL_REMAINDER_BLOCK_DELETED: 'PAYROLL_REMAINDER_BLOCK_DELETED',
  // Виды удержаний сотрудника (миграция 300): добавленные и снятые.
  PAYROLL_EMPLOYEE_DEDUCTIONS_SAVED: 'PAYROLL_EMPLOYEE_DEDUCTIONS_SAVED',
  // Плановая доплата (миграция 293) изменена — из окна сотрудника и из таблицы «Доплата»; null — снята.
  PAYROLL_PLANNED_SUPPLEMENT_SET: 'PAYROLL_PLANNED_SUPPLEMENT_SET',
  // Разовая доплата (миграция 315): месяц, сумма, основание — добавлена, изменена (было → стало), удалена.
  PAYROLL_ONE_TIME_SUPPLEMENT_ADDED: 'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED',
  PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED: 'PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED',
  PAYROLL_ONE_TIME_SUPPLEMENT_DELETED: 'PAYROLL_ONE_TIME_SUPPLEMENT_DELETED',
  // «Вернуть» удалённую разовую доплату (решение 15.12.2026): пометка удаления снята, доплата снова в расчёте.
  PAYROLL_ONE_TIME_SUPPLEMENT_RESTORED: 'PAYROLL_ONE_TIME_SUPPLEMENT_RESTORED',
  // «Без проезда» (миграция 315): период «с — по» — добавлен, изменён (было → стало), удалён.
  PAYROLL_COMPENSATION_STOP_ADDED: 'PAYROLL_COMPENSATION_STOP_ADDED',
  PAYROLL_COMPENSATION_STOP_UPDATED: 'PAYROLL_COMPENSATION_STOP_UPDATED',
  PAYROLL_COMPENSATION_STOP_DELETED: 'PAYROLL_COMPENSATION_STOP_DELETED',
  // «Без переработки» (миграция 335): период «с — по» — добавлен, изменён (было → стало), удалён.
  PAYROLL_OVERTIME_STOP_ADDED: 'PAYROLL_OVERTIME_STOP_ADDED',
  PAYROLL_OVERTIME_STOP_UPDATED: 'PAYROLL_OVERTIME_STOP_UPDATED',
  PAYROLL_OVERTIME_STOP_DELETED: 'PAYROLL_OVERTIME_STOP_DELETED',
  // «Расчёты по дням» (миграция 400): месяцы «с — по» — добавлены, изменены (было → стало), удалены.
  PAYROLL_SALARY_BY_DAYS_ADDED: 'PAYROLL_SALARY_BY_DAYS_ADDED',
  PAYROLL_SALARY_BY_DAYS_UPDATED: 'PAYROLL_SALARY_BY_DAYS_UPDATED',
  PAYROLL_SALARY_BY_DAYS_DELETED: 'PAYROLL_SALARY_BY_DAYS_DELETED',
  // «Доплата за общежитие» (миграция 317): период «с — по» — добавлен, изменён (было → стало), удалён.
  PAYROLL_DORMITORY_ALLOWANCE_ADDED: 'PAYROLL_DORMITORY_ALLOWANCE_ADDED',
  PAYROLL_DORMITORY_ALLOWANCE_UPDATED: 'PAYROLL_DORMITORY_ALLOWANCE_UPDATED',
  PAYROLL_DORMITORY_ALLOWANCE_DELETED: 'PAYROLL_DORMITORY_ALLOWANCE_DELETED',
  // «Просмотр табеля» (миграция 309): кого добавили и кого сняли у смотрящего.
  EMPLOYEE_TIMESHEET_VIEW_ACCESS_CHANGED: 'EMPLOYEE_TIMESHEET_VIEW_ACCESS_CHANGED',
  // «Выработка» (миграция 342): галочка поставлена или снята.
  EMPLOYEE_BRIGADE_OUTPUT_ACCESS_CHANGED: 'EMPLOYEE_BRIGADE_OUTPUT_ACCESS_CHANGED',
  // Галочка «Ставить КТУ своим бригадам» начальнику участка (миграция 370).
  EMPLOYEE_SUPERVISOR_KTU_ACCESS_CHANGED: 'EMPLOYEE_SUPERVISOR_KTU_ACCESS_CHANGED',
  // Галочка «Видеть зарплату своих сотрудников в табеле» руководителю (миграция 382).
  EMPLOYEE_TEAM_SALARY_ACCESS_CHANGED: 'EMPLOYEE_TEAM_SALARY_ACCESS_CHANGED',
  // «Проживание»/«Удержания» в назначениях (миграция 351): галочка вкладки поставлена или снята.
  EMPLOYEE_STAFF_TAB_ACCESS_CHANGED: 'EMPLOYEE_STAFF_TAB_ACCESS_CHANGED',
  // Персональный просмотр «Сотрудники на объектах» (миграция 409): галочка и объекты — до и после, одной записью.
  EMPLOYEE_PRESENCE_VIEW_ACCESS_CHANGED: 'EMPLOYEE_PRESENCE_VIEW_ACCESS_CHANGED',
  // «Общежитие» (миграция 314): проживание сотрудника — добавлено, изменено (было → стало), удалено.
  DORMITORY_STAY_ADDED: 'DORMITORY_STAY_ADDED',
  DORMITORY_STAY_UPDATED: 'DORMITORY_STAY_UPDATED',
  DORMITORY_STAY_DELETED: 'DORMITORY_STAY_DELETED',
  // Файлы компенсации аренды сотрудника (миграция 380): прикреплён, удалён.
  DORMITORY_COMPENSATION_FILE_UPLOADED: 'DORMITORY_COMPENSATION_FILE_UPLOADED',
  DORMITORY_COMPENSATION_FILE_DELETED: 'DORMITORY_COMPENSATION_FILE_DELETED',
  // Служебные квартиры «Проживания» (миграция 371): квартира — добавлена, изменена (было → стало), удалена.
  COMPANY_APARTMENT_ADDED: 'COMPANY_APARTMENT_ADDED',
  COMPANY_APARTMENT_UPDATED: 'COMPANY_APARTMENT_UPDATED',
  COMPANY_APARTMENT_DELETED: 'COMPANY_APARTMENT_DELETED',
  // Справочник общежитий «Проживания» (миграция 377): общежитие — добавлено, изменено (было → стало), удалено.
  DORMITORY_ADDED: 'DORMITORY_ADDED',
  DORMITORY_UPDATED: 'DORMITORY_UPDATED',
  DORMITORY_DELETED: 'DORMITORY_DELETED',
  // «История взысканий» «Общежития» (миграция 378): запись — добавлена, изменена (было → стало), удалена.
  DORMITORY_PENALTY_ADDED: 'DORMITORY_PENALTY_ADDED',
  DORMITORY_PENALTY_UPDATED: 'DORMITORY_PENALTY_UPDATED',
  DORMITORY_PENALTY_DELETED: 'DORMITORY_PENALTY_DELETED',
  // «Удержания» кадров (миграция 318): удержание сотрудника — добавлено, изменено (было → стало), удалено.
  STAFF_DEDUCTION_ADDED: 'STAFF_DEDUCTION_ADDED',
  STAFF_DEDUCTION_UPDATED: 'STAFF_DEDUCTION_UPDATED',
  STAFF_DEDUCTION_DELETED: 'STAFF_DEDUCTION_DELETED',
  // «Вернуть» удалённое удержание (решение 15.12.2026): пометка удаления снята.
  STAFF_DEDUCTION_RESTORED: 'STAFF_DEDUCTION_RESTORED',
  // «Питание на участок» (миграция 404): документ участка — создан, пересчитан, удалён (строки — STAFF_DEDUCTION_*).
  STAFF_DEDUCTION_DISTRIBUTION_ADDED: 'STAFF_DEDUCTION_DISTRIBUTION_ADDED',
  STAFF_DEDUCTION_DISTRIBUTION_UPDATED: 'STAFF_DEDUCTION_DISTRIBUTION_UPDATED',
  STAFF_DEDUCTION_DISTRIBUTION_DELETED: 'STAFF_DEDUCTION_DISTRIBUTION_DELETED',
  // Плановые удержания (миграция 357): назначено, изменено (было → стало), убрано с месяца (период закрыт), удалено.
  PAYROLL_PLANNED_DEDUCTION_ADDED: 'PAYROLL_PLANNED_DEDUCTION_ADDED',
  PAYROLL_PLANNED_DEDUCTION_UPDATED: 'PAYROLL_PLANNED_DEDUCTION_UPDATED',
  PAYROLL_PLANNED_DEDUCTION_CLOSED: 'PAYROLL_PLANNED_DEDUCTION_CLOSED',
  PAYROLL_PLANNED_DEDUCTION_REMOVED: 'PAYROLL_PLANNED_DEDUCTION_REMOVED',
  // «Вернуть» удалённое плановое удержание (миграция 419): пометка снята, в истории карточки — «возвращено».
  PAYROLL_PLANNED_DEDUCTION_RESTORED: 'PAYROLL_PLANNED_DEDUCTION_RESTORED',
  // «Табель → Зарплата» (миграция 330): выработка бригады и КТУ за месяц — было → стало;
  // пересчёт зафиксированного месяца (новая редакция или новый ввод) — итог и изменённые доли.
  BRIGADE_SALARY_OUTPUT_SET: 'BRIGADE_SALARY_OUTPUT_SET',
  BRIGADE_SALARY_KTU_SET: 'BRIGADE_SALARY_KTU_SET',
  BRIGADE_SALARY_RECALCULATED: 'BRIGADE_SALARY_RECALCULATED',
  // «Табель → Зарплата по объектам» (миграция 336): выработка бригады на объекте за месяц — было → стало.
  BRIGADE_SALARY_OBJECT_OUTPUT_SET: 'BRIGADE_SALARY_OBJECT_OUTPUT_SET',
  // «Доля», вписанная рублями (миграция 355): было → стало (null — по формуле).
  BRIGADE_SALARY_SHARE_SET: 'BRIGADE_SALARY_SHARE_SET',
} as const;

export type AuditAction = typeof AUDIT_ACTIONS[keyof typeof AUDIT_ACTIONS];

interface AuditEntry {
  user_id: string | null;
  action: AuditAction;
  entity_type?: string;
  entity_id?: string;
  details?: Record<string, unknown>;
  ip_address?: string;
  user_agent?: string;
}

const AUDIT_SELECT_COLUMNS =
  'id, user_id, action, entity_type, entity_id, details, ip_address, created_at';

interface IAuditLogRow {
  id: string;
  user_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: Record<string, unknown> | null;
  ip_address: string | null;
  created_at: string;
}

export const auditService = {
  async log(entry: AuditEntry): Promise<void> {
    try {
      await execute(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, ip_address, user_agent)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [
          entry.user_id || null,
          entry.action,
          entry.entity_type || null,
          entry.entity_id || null,
          entry.details ? JSON.stringify(entry.details) : null,
          entry.ip_address || null,
          entry.user_agent || null,
        ],
      );
    } catch (error) {
      console.error('Audit log failed:', error);
    }
  },

  /** Как log, но ошибку не глотает: «нет записи — нет действия» там, где след обязателен (выдача учёток портала). */
  async logStrict(entry: AuditEntry): Promise<void> {
    await execute(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        entry.user_id || null,
        entry.action,
        entry.entity_type || null,
        entry.entity_id || null,
        entry.details ? JSON.stringify(entry.details) : null,
        entry.ip_address || null,
        entry.user_agent || null,
      ],
    );
  },

  /**
   * Аудит внутри чужой транзакции: пишет ТЕМ ЖЕ клиентом и НЕ глотает ошибку
   * (в отличие от log выше). Нужен там, где след обязателен: не записался
   * аудит — откатывается и сама операция.
   */
  async logWithClient(client: PoolClient, entry: AuditEntry): Promise<void> {
    await client.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        entry.user_id || null,
        entry.action,
        entry.entity_type || null,
        entry.entity_id || null,
        entry.details ? JSON.stringify(entry.details) : null,
        entry.ip_address || null,
        entry.user_agent || null,
      ],
    );
  },

  /**
   * Создаёт аудит запись из Express Request
   */
  async logFromRequest(
    req: Request,
    userId: string | null,
    action: AuditAction,
    options?: {
      entityType?: string;
      entityId?: string;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    await this.log({
      user_id: userId,
      action,
      entity_type: options?.entityType,
      entity_id: options?.entityId,
      details: options?.details,
      ip_address: req.ip || req.socket.remoteAddress,
      user_agent: req.headers['user-agent'],
    });
  },

  /** То же, что logFromRequest, но внутри транзакции вызывающего (см. logWithClient). */
  async logFromRequestWithClient(
    client: PoolClient,
    req: Request,
    userId: string | null,
    action: AuditAction,
    options?: {
      entityType?: string;
      entityId?: string;
      details?: Record<string, unknown>;
    }
  ): Promise<void> {
    await this.logWithClient(client, {
      user_id: userId,
      action,
      entity_type: options?.entityType,
      entity_id: options?.entityId,
      details: options?.details,
      ip_address: req.ip || req.socket.remoteAddress,
      user_agent: req.headers['user-agent'],
    });
  },

  async getByUser(userId: string, limit = 100) {
    return query<IAuditLogRow>(
      `SELECT ${AUDIT_SELECT_COLUMNS}
         FROM audit_logs
        WHERE user_id = $1::uuid
        ORDER BY created_at DESC
        LIMIT $2`,
      [userId, limit],
    );
  },

  async getByAction(action: AuditAction, limit = 100) {
    return query<IAuditLogRow>(
      `SELECT ${AUDIT_SELECT_COLUMNS}
         FROM audit_logs
        WHERE action = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [action, limit],
    );
  },

  async getAll(limit = 100, offset = 0) {
    const rows = await query<IAuditLogRow & { total_count: number }>(
      `SELECT ${AUDIT_SELECT_COLUMNS},
              count(*) OVER ()::int AS total_count
         FROM audit_logs
        ORDER BY created_at DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    const total = rows.length > 0 ? rows[0].total_count : 0;
    const data = rows.map(({ total_count: _t, ...rest }) => rest as IAuditLogRow);
    if (data.length === 0) {
      const totalRow = await queryOne<{ total: number }>(
        'SELECT count(*)::int AS total FROM audit_logs',
      );
      return { data, count: totalRow?.total ?? 0 };
    }
    return { data, count: total };
  },
};
