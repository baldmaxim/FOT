import { describe, expect, it, vi } from 'vitest';

vi.mock('../config/postgres.js', () => ({ query: vi.fn() }));

const { dataApiSchemaService } = await import('./data-api-schema.service.js');

// Служебные данные авторизации закрыты для выдачи ключам (миграция 410): профиль учётки, ссылки Telegram, настройки
// с секретами; поля паролей и токенов в любой таблице. Действующие выдачи прода под запрет не попадают.

describe('запрет служебных данных авторизации', () => {
  it('таблицы user_profiles, telegram_link_tokens, system_settings закрыты', () => {
    for (const table of ['user_profiles', 'telegram_link_tokens', 'system_settings', 'data_api_keys']) {
      expect(dataApiSchemaService.isForbiddenTable(table)).toBe(true);
    }
  });

  it('поля паролей и токенов закрыты в любой таблице', () => {
    for (const field of [
      'reset_token', 'reset_token_expires', 'token_version', 'token_hash', 'key_hash', 'password_enc', 'password_hash',
      'eval_token', 'generation_token', 'totp_secret',
    ]) {
      expect(dataApiSchemaService.isForbiddenField(field)).toBe(true);
    }
  });

  it('счётчики токенов LLM и поля действующих выдач прода не задеты', () => {
    for (const field of ['prompt_tokens', 'completion_tokens', 'cached_tokens']) {
      expect(dataApiSchemaService.isForbiddenField(field)).toBe(false);
    }
    // api_1C, OdintsovV2, api_1C_test на 11.12.2026: employees, org_departments, employee_assignments, skud_events.
    const granted = [
      'archived_at', 'birth_date', 'country', 'created_at', 'current_salary', 'current_status', 'department_locked',
      'dismissal_apply_started_at', 'dismissal_date', 'doc_receipt_date', 'email', 'employment_status',
      'excluded_from_timesheet', 'excluded_from_timesheet_at', 'excluded_from_timesheet_date', 'first_name', 'full_name',
      'hire_date', 'id', 'is_archived', 'last_name', 'middle_name', 'name_locked', 'org_department_id',
      'patent_expiry_date', 'patent_issue_date', 'pension_number', 'permit_expiry_date', 'position_id',
      'registration_cat1', 'registration_cat4', 'salary_actual', 'salary_calculated', 'sigur_employee_id', 'staff_units',
      'tab_number', 'timesheet_export_mode', 'timesheet_export_object_id', 'updated_at', 'work_object',
      'effective_from', 'effective_to', 'employee_id', 'is_primary', 'description', 'is_active', 'kind', 'name',
      'parent_id', 'access_point', 'direction', 'event_at', 'event_date', 'event_time',
    ];
    expect(granted.filter(field => dataApiSchemaService.isForbiddenField(field))).toEqual([]);
    for (const table of ['employees', 'org_departments', 'employee_assignments', 'skud_events']) {
      expect(dataApiSchemaService.isForbiddenTable(table)).toBe(false);
    }
  });
});
