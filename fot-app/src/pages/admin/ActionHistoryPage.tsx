import { useEffect, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { actionHistoryApi } from '../../api/actionHistory';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import { formatScheduleChangeDetails, formatScheduleTemplateDetails } from './actionHistorySchedule';
import styles from './ActionHistoryPage.module.css';

const ACTION_LABELS: Record<string, string> = {
  LOGIN: 'Вход в систему',
  LOGOUT: 'Выход из системы',
  LOGIN_FAILED: 'Ошибка входа',
  PASSWORD_RESET_REQUESTED: 'Запрос сброса пароля',
  PASSWORD_RESET_COMPLETED: 'Сброс пароля',
  '2FA_ENABLED': '2FA включена',
  '2FA_DISABLED': '2FA отключена',
  '2FA_VERIFIED': '2FA подтверждена',
  '2FA_FAILED': 'Ошибка 2FA',
  USER_APPROVED: 'Пользователь одобрен',
  USER_REJECTED: 'Пользователь отклонён',
  USER_DELETED: 'Пользователь удалён',
  BLACKLIST_ADDED: 'Внесён в чёрный список',
  BLACKLIST_REMOVED: 'Снят из чёрного списка',
  BLACKLIST_ENFORCED: 'Блокировка по чёрному списку применена',
  BLACKLIST_BLOCKED_ATTEMPT: 'Попытка заблокированного действия',
  BLACKLIST_MEMO_ADDED: 'Приложена служебная записка',
  BLACKLIST_MEMO_REMOVED: 'Удалена служебная записка',
  EMAIL_CONFIRMED: 'Email подтверждён',
  EMAIL_CHANGED: 'Почта изменена',
  POSITION_CHANGED: 'Должность изменена',
  ROLE_CHANGED: 'Роль изменена',
  CHAT_INBOUND_MODE_CHANGED: 'Режим чата изменён',
  ORG_ASSIGNED: 'Организация назначена',
  NAME_CHANGED: 'Имя изменено',
  USER_DEPARTMENT_ACCESS_CHANGED: 'Доступ к отделу изменён',
  ORG_CREATED: 'Отдел создан',
  ORG_UPDATED: 'Отдел обновлён',
  ORG_DELETED: 'Отдел удалён',
  VIEW_EMPLOYEES: 'Просмотр сотрудников',
  EXPORT_EMPLOYEES_VIEW: 'Выгрузка таблицы сотрудников',
  UPDATE_STAFF_COMMENT: 'Комментарий к сотруднику изменён',
  CREATE_EMPLOYEE: 'Сотрудник создан',
  UPDATE_EMPLOYEE: 'Сотрудник обновлён',
  DELETE_EMPLOYEE: 'Сотрудник удалён',
  DELETE_ALL_EMPLOYEES: 'Все сотрудники удалены',
  ARCHIVE_EMPLOYEE: 'Сотрудник архивирован',
  RESTORE_EMPLOYEE: 'Сотрудник восстановлен',
  FIRE_EMPLOYEE: 'Сотрудник уволен',
  REHIRE_EMPLOYEE: 'Сотрудник принят повторно',
  EMPLOYEE_DEACTIVATED: 'Переведён в неактивные',
  EMPLOYEE_REACTIVATED: 'Возвращён в активные',
  MOVE_EMPLOYEE_DEPARTMENT: 'Перевод в отдел',
  EMPLOYEE_SCHEDULE_CHANGED: 'График сотрудника изменён',
  WORK_SCHEDULE_CREATED: 'Шаблон графика создан',
  WORK_SCHEDULE_UPDATED: 'Шаблон графика изменён',
  WORK_SCHEDULE_ARCHIVED: 'Шаблон графика в архиве',
  IMPORT_EMPLOYEES: 'Импорт сотрудников',
  ENRICH_EMPLOYEES: 'Обогащение данных',
  ENRICH_EMPLOYEES_CONTACTS: 'Обогащение контактов',
  CREATE_ORG_DEPARTMENT: 'Создан подразделение',
  UPDATE_ORG_DEPARTMENT: 'Подразделение обновлено',
  DELETE_ORG_DEPARTMENT: 'Подразделение удалено',
  MOVE_ORG_DEPARTMENT_BATCH: 'Подразделения перемещены',
  DELETE_ORG_DEPARTMENT_RECURSIVE: 'Подразделение удалено рекурсивно',
  CLEAR_STRUCTURE: 'Структура очищена',
  VIEW_TIMESHEET: 'Просмотр табеля',
  CREATE_TIMESHEET_ENTRY: 'Запись в табель',
  UPDATE_TIMESHEET_ENTRY: 'Табель обновлён',
  IMPORT_TIMESHEET: 'Табель импортирован',
  TIMESHEET_APPROVAL_SUBMITTED: 'Табель подан',
  TIMESHEET_APPROVAL_APPROVED: 'Табель утверждён',
  TIMESHEET_APPROVAL_REJECTED: 'Табель отклонён',
  TIMESHEET_APPROVAL_RETURNED_TO_REWORK: 'Табель возвращён на доработку',
  VIEW_SKUD: 'Просмотр СКУД',
  IMPORT_SKUD: 'СКУД импортирован',
  CLEAR_SKUD: 'СКУД очищен',
  CLEAN_SKUD_DUPLICATES: 'Дубликаты СКУД удалены',
  SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED: 'Изменены «Организации заказчиков»',
  SYNC_SIGUR: 'Синхронизация Sigur',
  SYNC_SIGUR_EMPLOYEE: 'Синхронизация сотрудника Sigur',
  MATCH_EMPLOYEES: 'Сотрудники сопоставлены',
  VIEW_SALARY: 'Просмотр зарплаты',
  UPDATE_SALARY: 'Зарплата обновлена',
  ENRICH_SALARY: 'Обогащение зарплат',
  ENRICH_SALARY_HISTORY: 'Обогащение истории зарплат',
  UPDATE_LEAVE_REQUEST_REASON: 'Текст заявления изменён',
  UPDATE_LEAVE_REQUEST_CORRECTION_HOURS: 'Часы корректировки изменены',
  UPDATE_LEAVE_REQUEST_TYPE: 'Категория заявления изменена',
};

const TIMESHEET_STATUS_LABELS: Record<string, string> = {
  work: 'Работа в выходной/праздник',
  manual: 'Работа',
  remote: 'Удалёнка',
  sick: 'Больничный',
  vacation: 'Отпуск',
  dayoff: 'Выходной',
  absent: 'Неявка',
  unpaid: 'За свой счёт',
  educational_leave: 'Учебный отпуск',
  sick_worked: 'Работа на больничном',
  study_day: 'Учебный день',
};

const CHAT_INBOUND_LABELS: Record<string, string> = {
  open: 'Открыт',
  requests_only: 'Только по запросу',
  disabled: 'Запрещён',
};

const ACTION_GROUPS: Record<string, string[]> = {
  'Аутентификация': ['LOGIN', 'LOGOUT', 'LOGIN_FAILED', 'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', '2FA_ENABLED', '2FA_DISABLED', '2FA_VERIFIED', '2FA_FAILED'],
  'Пользователи': ['USER_APPROVED', 'USER_REJECTED', 'USER_DELETED', 'EMAIL_CONFIRMED', 'EMAIL_CHANGED', 'POSITION_CHANGED', 'ROLE_CHANGED', 'NAME_CHANGED', 'USER_DEPARTMENT_ACCESS_CHANGED', 'CHAT_INBOUND_MODE_CHANGED', 'ORG_ASSIGNED', 'BLACKLIST_ADDED', 'BLACKLIST_REMOVED', 'BLACKLIST_ENFORCED', 'BLACKLIST_BLOCKED_ATTEMPT', 'BLACKLIST_MEMO_ADDED', 'BLACKLIST_MEMO_REMOVED'],
  'Сотрудники': ['VIEW_EMPLOYEES', 'EXPORT_EMPLOYEES_VIEW', 'UPDATE_STAFF_COMMENT', 'CREATE_EMPLOYEE', 'UPDATE_EMPLOYEE', 'DELETE_EMPLOYEE', 'DELETE_ALL_EMPLOYEES', 'ARCHIVE_EMPLOYEE', 'RESTORE_EMPLOYEE', 'FIRE_EMPLOYEE', 'REHIRE_EMPLOYEE', 'EMPLOYEE_DEACTIVATED', 'EMPLOYEE_REACTIVATED', 'MOVE_EMPLOYEE_DEPARTMENT', 'EMPLOYEE_SCHEDULE_CHANGED', 'IMPORT_EMPLOYEES', 'ENRICH_EMPLOYEES', 'ENRICH_EMPLOYEES_CONTACTS'],
  'Графики работы': ['WORK_SCHEDULE_CREATED', 'WORK_SCHEDULE_UPDATED', 'WORK_SCHEDULE_ARCHIVED'],
  'Структура': ['ORG_CREATED', 'ORG_UPDATED', 'ORG_DELETED', 'CREATE_ORG_DEPARTMENT', 'UPDATE_ORG_DEPARTMENT', 'DELETE_ORG_DEPARTMENT', 'MOVE_ORG_DEPARTMENT_BATCH', 'DELETE_ORG_DEPARTMENT_RECURSIVE', 'CLEAR_STRUCTURE'],
  'Табель': ['VIEW_TIMESHEET', 'CREATE_TIMESHEET_ENTRY', 'UPDATE_TIMESHEET_ENTRY', 'IMPORT_TIMESHEET', 'TIMESHEET_APPROVAL_SUBMITTED', 'TIMESHEET_APPROVAL_APPROVED', 'TIMESHEET_APPROVAL_REJECTED', 'TIMESHEET_APPROVAL_RETURNED_TO_REWORK'],
  'СКУД / Sigur': ['VIEW_SKUD', 'IMPORT_SKUD', 'CLEAR_SKUD', 'CLEAN_SKUD_DUPLICATES', 'SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED', 'SYNC_SIGUR', 'SYNC_SIGUR_EMPLOYEE', 'MATCH_EMPLOYEES'],
  'Зарплата': ['VIEW_SALARY', 'UPDATE_SALARY', 'ENRICH_SALARY', 'ENRICH_SALARY_HISTORY'],
  'Заявления': ['UPDATE_LEAVE_REQUEST_REASON', 'UPDATE_LEAVE_REQUEST_CORRECTION_HOURS', 'UPDATE_LEAVE_REQUEST_TYPE'],
};

const PAGE_SIZE = 50;

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function actionClass(action: string): string {
  if (['LOGIN_FAILED', '2FA_FAILED', 'USER_REJECTED', 'BLACKLIST_ADDED', 'BLACKLIST_BLOCKED_ATTEMPT', 'DELETE_EMPLOYEE', 'DELETE_ALL_EMPLOYEES', 'FIRE_EMPLOYEE', 'CLEAR_SKUD', 'CLEAR_STRUCTURE'].includes(action)) return styles.tagDanger;
  if (['LOGIN', '2FA_VERIFIED', 'USER_APPROVED', 'CREATE_EMPLOYEE', 'TIMESHEET_APPROVAL_APPROVED'].includes(action)) return styles.tagSuccess;
  if (['UPDATE_EMPLOYEE', 'UPDATE_SALARY', 'TIMESHEET_APPROVAL_SUBMITTED', 'SYNC_SIGUR'].includes(action)) return styles.tagInfo;
  return styles.tagDefault;
}

function asString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso || typeof iso !== 'string') return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : iso;
}

function employeeTag(details: Record<string, unknown>): string {
  const fio = asString(details.employee_full_name) || asString(details.employee_name) || asString(details.full_name);
  if (fio) return fio;
  const id = asString(details.employee_id);
  return id ? `сотрудник #${id}` : '';
}

function formatDetails(action: string, details: Record<string, unknown> | null): string {
  if (!details || typeof details !== 'object') return '';

  const fio = asString(details.employee_full_name) || asString(details.full_name);

  switch (action) {
    case 'LOGIN_FAILED': {
      const email = asString(details.email);
      const reason = asString(details.reason);
      const ru = reason === 'Invalid login credentials' ? 'неверный email или пароль' : reason;
      if (email && ru) return `${email} — ${ru}`;
      return email || ru || '';
    }
    case 'PASSWORD_RESET_REQUESTED': {
      const email = asString(details.email);
      return email ? `Email: ${email}` : '';
    }
    case 'PASSWORD_RESET_COMPLETED': {
      const method = asString(details.method);
      return method === 'reset_token' ? 'По ссылке сброса' : (method || '');
    }
    case 'MOVE_EMPLOYEE_DEPARTMENT': {
      const from = asString(details.from_department_name) || asString(details.from_department_id) || '—';
      const to = asString(details.to_department_name) || asString(details.to_department_id) || asString(details.org_department_id) || '—';
      const prefix = fio ? `${fio}: ` : '';
      return `${prefix}«${from}» → «${to}»`;
    }
    case 'EMPLOYEE_SCHEDULE_CHANGED':
      return formatScheduleChangeDetails(details);
    case 'WORK_SCHEDULE_CREATED':
    case 'WORK_SCHEDULE_UPDATED':
    case 'WORK_SCHEDULE_ARCHIVED':
      return formatScheduleTemplateDetails(action, details);
    case 'CREATE_EMPLOYEE': {
      const dept = asString(details.department_name) || asString(details.org_department_id);
      if (fio && dept) return `${fio}, отдел «${dept}»`;
      return fio || dept || '';
    }
    case 'FIRE_EMPLOYEE':
    case 'REHIRE_EMPLOYEE':
    case 'EMPLOYEE_DEACTIVATED':
    case 'EMPLOYEE_REACTIVATED':
    case 'ARCHIVE_EMPLOYEE':
    case 'RESTORE_EMPLOYEE':
    case 'DELETE_EMPLOYEE': {
      const reason = asString(details.reason);
      if (fio && reason) return `${fio}, причина: ${reason}`;
      return fio || '';
    }
    case 'UPDATE_SALARY': {
      const from = asString(details.old_salary) || asString(details.from);
      const to = asString(details.new_salary) || asString(details.to);
      if (fio && from && to) return `${fio}: ${from} → ${to} ₽`;
      if (from && to) return `${from} → ${to} ₽`;
      return fio || '';
    }
    case 'ROLE_CHANGED': {
      const from = asString(details.from) || asString(details.old) || asString(details.previous);
      const to = asString(details.to) || asString(details.new) || asString(details.current);
      if (from && to) return `«${from}» → «${to}»`;
      return to || from || '';
    }
    case 'POSITION_CHANGED': {
      const to = asString(details.new_position_type) || asString(details.to) || asString(details.position_type);
      const from = asString(details.from) || asString(details.old);
      const full = asString(details.full_name);
      const prefix = full ? `${full}: ` : '';
      if (from && to) return `${prefix}«${from}» → «${to}»`;
      return to ? `${prefix}Новая должность: ${to}` : '';
    }
    case 'EMAIL_CHANGED': {
      const from = asString(details.old_email);
      const to = asString(details.new_email);
      const card = details.card_updated === true ? ' (и в карточке сотрудника)' : '';
      if (from && to) return `${from} → ${to}${card}`;
      return to || '';
    }
    case 'NAME_CHANGED': {
      const full = asString(details.full_name);
      const from = asString(details.from) || asString(details.old);
      const to = asString(details.to) || asString(details.new) || full;
      if (from && to) return `«${from}» → «${to}»`;
      return to || '';
    }
    case 'USER_APPROVED': {
      const pt = asString(details.position_type);
      return pt ? `Должность: ${pt}` : '';
    }
    case 'CHAT_INBOUND_MODE_CHANGED': {
      const mode = asString(details.chat_inbound_mode);
      return mode ? `Режим: ${CHAT_INBOUND_LABELS[mode] ?? mode}` : '';
    }
    case 'USER_DEPARTMENT_ACCESS_CHANGED': {
      const n = asString(details.assigned_department_count) || asString(details.imported_department_count);
      const name = asString(details.employee_full_name) || asString(details.employee_name) || asString(details.full_name);
      const raw = details.assigned_department_names;
      const depts = Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
      const deptList = depts.length
        ? (depts.length <= 3 ? depts.join(', ') : `${depts.slice(0, 3).join(', ')} (+${depts.length - 3})`)
        : '';
      if (name && deptList) return `${name} → ${deptList}`;
      if (name && n) return `${name}: ${n} отдел(ов)`;
      if (deptList) return deptList;
      if (n) return `Назначено: ${n} отдел(ов)`;
      return '';
    }
    case 'UPDATE_EMPLOYEE': {
      const raw = details.updated_fields ?? details.changed_fields;
      const fields = Array.isArray(raw) ? raw.map(String) : null;
      const source = asString(details.source);
      if (fields && fields.length > 0) {
        const list = `${fields.slice(0, 3).join(', ')}${fields.length > 3 ? ` (+${fields.length - 3})` : ''}`;
        return source ? `Поля: ${list} (источник: ${source})` : `Поля: ${list}`;
      }
      return fio || '';
    }
    case 'CREATE_TIMESHEET_ENTRY': {
      const status = asString(details.status);
      const label = status ? (TIMESHEET_STATUS_LABELS[status] ?? status) : null;
      const d = fmtDate(asString(details.work_date));
      const who = employeeTag(details);
      const parts = [label, d].filter(Boolean).join(', ');
      return who ? `${who}: ${parts}` : parts;
    }
    case 'UPDATE_TIMESHEET_ENTRY': {
      if (typeof details.count === 'number') {
        const s = asString(details.status);
        const label = s ? (TIMESHEET_STATUS_LABELS[s] ?? s) : null;
        const emps = typeof details.employees === 'number' ? details.employees : null;
        const rawNames = details.employee_names;
        const names = Array.isArray(rawNames) ? rawNames.map(String).filter(Boolean) : [];
        const namesStr = names.length
          ? (names.length <= 2 ? names.join(', ') : `${names.slice(0, 2).join(', ')} (+${names.length - 2})`)
          : '';
        const df = fmtDate(asString(details.date_from));
        const dt = fmtDate(asString(details.date_to));
        const period = df && dt ? (df === dt ? df : `${df} – ${dt}`) : '';
        const head = namesStr || (emps ? `${emps} сотруд.` : '');
        const parts = [label, period, `${details.count} записей`].filter(Boolean).join(', ');
        return head ? `${head}: ${parts}` : `Массово: ${parts}`;
      }
      const objName = asString(details.object_name);
      if (objName || asString(details.object_key)) {
        const who = employeeTag(details);
        const d = fmtDate(asString(details.work_date));
        const hours = asString(details.hours_worked);
        const parts = [objName && `объект «${objName}»`, hours && `${hours} ч`, d].filter(Boolean).join(', ');
        return who ? `${who}: ${parts}` : parts;
      }
      const status = asString(details.status);
      const label = status ? (TIMESHEET_STATUS_LABELS[status] ?? status) : null;
      const d = fmtDate(asString(details.work_date));
      const who = employeeTag(details);
      const parts = [label, d].filter(Boolean).join(', ');
      return who ? `${who}: ${parts}` : parts;
    }
    case 'TIMESHEET_APPROVAL_SUBMITTED':
    case 'TIMESHEET_APPROVAL_APPROVED':
    case 'TIMESHEET_APPROVAL_REJECTED':
    case 'TIMESHEET_APPROVAL_RETURNED_TO_REWORK': {
      const deptName = asString(details.department_name);
      const deptId = asString(details.department_id);
      const dept = deptName ? `«${deptName}»` : (deptId ? `отдел #${deptId}` : '');
      const from = fmtDate(asString(details.start_date));
      const to = fmtDate(asString(details.end_date));
      const period = from && to ? `${from} – ${to}` : '';
      return [dept, period].filter(Boolean).join(', ');
    }
    case 'EXCLUDE_FROM_TIMESHEET': {
      const deptName = asString(details.department_name);
      const deptId = asString(details.department_id);
      const dept = deptName ? `«${deptName}»` : (deptId ? `отдел #${deptId}` : '');
      const who = employeeTag(details);
      return [who, dept].filter(Boolean).join(' → ');
    }
    case 'IMPORT_TIMESHEET': {
      const count = asString(details.count) || asString(details.imported);
      return count ? `Импортировано записей: ${count}` : '';
    }
    case 'IMPORT_EMPLOYEES':
    case 'ENRICH_EMPLOYEES':
    case 'ENRICH_EMPLOYEES_CONTACTS':
    case 'ENRICH_SALARY':
    case 'ENRICH_SALARY_HISTORY': {
      const u = asString(details.updated);
      const t = asString(details.total);
      const e = Array.isArray(details.errors) ? details.errors.length : asString(details.errors);
      if (u && t) return `Обновлено ${u} из ${t}${e ? ` (ошибок: ${e})` : ''}`;
      if (u) return `Обновлено: ${u}`;
      return '';
    }
    case 'VIEW_EMPLOYEES':
    case 'VIEW_TIMESHEET':
    case 'VIEW_SALARY':
    case 'VIEW_SKUD': {
      const c = asString(details.count);
      return c ? `Записей: ${c}` : '';
    }
    case 'DELETE_ALL_EMPLOYEES': {
      const d = asString(details.deleted);
      return d ? `Удалено: ${d}` : '';
    }
    default: {
      try {
        const json = JSON.stringify(details);
        return json.length > 80 ? `${json.slice(0, 80)}…` : json;
      } catch {
        return '';
      }
    }
  }
}

export const ActionHistoryPage: FC = () => {
  const [action, setAction] = useState('');
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);

  const debouncedSearch = useDebouncedValue(search.trim(), 300);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch]);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['action-history', action, debouncedSearch, dateFrom, dateTo, page],
    queryFn: () => actionHistoryApi.getLogs({
      action: action || undefined,
      q: debouncedSearch || undefined,
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      page,
      limit: PAGE_SIZE,
    }),
    staleTime: 30_000,
    placeholderData: prev => prev,
  });

  const logs = data?.data ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const handleFilterChange = () => setPage(1);

  return (
    <div className={styles.page}>
      <div className={styles.filters}>
        <select
          className={styles.select}
          value={action}
          onChange={e => { setAction(e.target.value); handleFilterChange(); }}
        >
          <option value="">Все действия</option>
          {Object.entries(ACTION_GROUPS).map(([group, actions]) => (
            <optgroup key={group} label={group}>
              {actions.map(a => (
                <option key={a} value={a}>{ACTION_LABELS[a] ?? a}</option>
              ))}
            </optgroup>
          ))}
        </select>

        <input
          type="search"
          className={`${styles.input} ${styles.search}`}
          value={search}
          maxLength={64}
          placeholder="Поиск: пользователь, подробности"
          onChange={e => setSearch(e.target.value)}
        />

        <input
          type="date"
          className={styles.input}
          value={dateFrom}
          onChange={e => { setDateFrom(e.target.value); handleFilterChange(); }}
          title="С даты"
        />
        <input
          type="date"
          className={styles.input}
          value={dateTo}
          onChange={e => { setDateTo(e.target.value); handleFilterChange(); }}
          title="По дату"
        />

        {(action || search || dateFrom || dateTo) && (
          <button
            className={styles.btnClear}
            onClick={() => { setAction(''); setSearch(''); setDateFrom(''); setDateTo(''); setPage(1); }}
          >
            Сбросить
          </button>
        )}

        <span className={styles.total}>
          {isLoading ? '…' : `${total.toLocaleString('ru')} записей`}
        </span>
      </div>

      {isError && <div className={styles.error}>Ошибка загрузки истории действий</div>}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Дата и время</th>
              <th>Пользователь</th>
              <th>Действие</th>
              <th>Подробности</th>
              <th>Объект</th>
              <th>ID объекта</th>
              <th>IP</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr>
                <td colSpan={7} className={styles.loading}>Загрузка…</td>
              </tr>
            ) : logs.length === 0 ? (
              <tr>
                <td colSpan={7} className={styles.empty}>Записей не найдено</td>
              </tr>
            ) : logs.map(log => {
              const detailsText = formatDetails(log.action, log.details);
              const detailsTitle = log.details ? JSON.stringify(log.details, null, 2) : undefined;
              return (
                <tr key={log.id}>
                  <td className={styles.date}>{formatDate(log.created_at)}</td>
                  <td className={styles.user}>{log.user_name ?? <span className={styles.muted}>—</span>}</td>
                  <td>
                    <span className={`${styles.tag} ${actionClass(log.action)}`}>
                      {actionLabel(log.action)}
                    </span>
                  </td>
                  <td title={detailsTitle}>
                    {detailsText || <span className={styles.muted}>—</span>}
                  </td>
                  <td className={styles.muted}>{log.entity_type ?? '—'}</td>
                  <td className={styles.muted}>{log.entity_id ?? '—'}</td>
                  <td className={styles.ip}>{log.ip_address ?? '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className={styles.pagination}>
          <button
            className={styles.pageBtn}
            disabled={page <= 1}
            onClick={() => setPage(p => p - 1)}
          >
            ‹
          </button>
          <span className={styles.pageInfo}>
            {page} / {totalPages}
          </span>
          <button
            className={styles.pageBtn}
            disabled={page >= totalPages}
            onClick={() => setPage(p => p + 1)}
          >
            ›
          </button>
        </div>
      )}
    </div>
  );
};
