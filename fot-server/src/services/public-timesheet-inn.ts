// ИНН сотрудника в теле табеля для 1С (GET /timesheets/{id}, GET /dismissal-timesheets/{id}).
// Дописывается при выдаче из карточки: в сохранённую версию и её content_hash не входит, иначе
// все выгруженные табели стали бы stale. Не заполнен, не расшифровался или неверная контрольная сумма — null.

import { query } from '../config/postgres.js';
import { decryptFieldSafe } from './hr-crypto.service.js';
import { isValidPersonInn } from './hr-1c-persons/parse.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const employeeIdOf = (employee: unknown): number | null => {
  if (!isRecord(employee) || !isRecord(employee.identity)) return null;
  const id = Number(employee.identity.employee_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const loadInnByEmployee = async (ids: number[]): Promise<Map<number, string>> => {
  const rows = await query<{ employee_id: number; inn_enc: string | null }>(
    `SELECT employee_id, inn_enc FROM employee_hr_profiles
      WHERE employee_id = ANY($1::int[]) AND inn_enc IS NOT NULL`,
    [ids],
  );
  const innById = new Map<number, string>();
  for (const row of rows) {
    const inn = decryptFieldSafe(row.inn_enc)?.replace(/\D/g, '') ?? '';
    if (isValidPersonInn(inn)) innById.set(Number(row.employee_id), inn);
  }
  return innById;
};

/** Копия тела табеля, где у каждого сотрудника identity.inn — ИНН из карточки или null. */
export const attachEmployeeInn = async <T extends Record<string, unknown>>(payload: T): Promise<T> => {
  const employees = payload.employees;
  if (!Array.isArray(employees) || employees.length === 0) return payload;

  const ids = [...new Set(employees.map(employeeIdOf).filter((id): id is number => id != null))];
  const innById = ids.length > 0 ? await loadInnByEmployee(ids) : new Map<number, string>();

  return {
    ...payload,
    employees: employees.map(employee => {
      if (!isRecord(employee) || !isRecord(employee.identity)) return employee;
      const id = employeeIdOf(employee);
      return { ...employee, identity: { ...employee.identity, inn: id != null ? innById.get(id) ?? null : null } };
    }),
  };
};
