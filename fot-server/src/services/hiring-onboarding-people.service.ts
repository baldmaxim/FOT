/**
 * Кого предложить руководителем бланка: кто утвердил кандидата → руководители отдела заявки (с подъёмом к родителю,
 * если у отдела руководителя нет) → автор заявки. Плюс поиск по ФИО среди работающих с доступом в FOT.
 */
import { query, queryOne } from '../config/postgres.js';
import { listDepartmentManagers } from './department-managers.service.js';
import type { IOnboardingPerson } from './hiring-onboarding.service.js';

export interface IManagerOption extends IOnboardingPerson {
  reason: 'approved_by' | 'department' | 'author' | 'search';
}

const PERSON_SQL = `
  SELECT DISTINCT ON (up.id) up.id::text AS user_id, COALESCE(e.full_name, up.full_name) AS full_name, p.name AS position
    FROM user_profiles up
    JOIN employees e ON e.id = up.employee_id
    LEFT JOIN positions p ON p.id = e.position_id
   WHERE up.is_approved = true AND e.employment_status = 'active' AND e.is_archived = false`;

const loadPeopleByUserIds = (userIds: string[]): Promise<IOnboardingPerson[]> => (
  userIds.length === 0 ? Promise.resolve([]) : query<IOnboardingPerson>(`${PERSON_SQL} AND up.id = ANY($1::uuid[]) ORDER BY up.id`, [userIds])
);

const loadPeopleByEmployeeIds = (employeeIds: number[]): Promise<IOnboardingPerson[]> => (
  employeeIds.length === 0
    ? Promise.resolve([])
    : query<IOnboardingPerson>(`${PERSON_SQL} AND e.id = ANY($1::int[]) ORDER BY up.id`, [employeeIds])
);

/** Руководители отдела; нет своих — ближайшего родителя (до 10 уровней). */
const loadDepartmentManagerPeople = async (departmentId: string | null): Promise<IOnboardingPerson[]> => {
  if (!departmentId) return [];
  const chain = await query<{ id: string }>(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, 0 AS depth FROM org_departments WHERE id = $1::uuid
       UNION ALL
       SELECT d.id, d.parent_id, up.depth + 1 FROM org_departments d JOIN up ON d.id = up.parent_id WHERE up.depth < 10
     )
     SELECT id::text AS id FROM up ORDER BY depth`,
    [departmentId],
  );
  const managers = await listDepartmentManagers(chain.map(row => row.id));
  for (const { id } of chain) {
    const people = await loadPeopleByEmployeeIds(managers.get(id) ?? []);
    if (people.length > 0) return people;
  }
  return [];
};

export interface ICandidateContext {
  candidate_id: number;
  request_id: number;
  full_name: string;
  status: string;
  position_title: string | null;
  department_id: string | null;
  department_name: string | null;
  approved_by: string | null;
  author_user_id: string | null;
}

export async function loadCandidateContext(candidateId: number): Promise<ICandidateContext | null> {
  return queryOne<ICandidateContext>(
    `SELECT c.id::int AS candidate_id, c.request_id::int AS request_id, c.full_name, c.status, r.position_title,
            r.department_id::text AS department_id, d.name AS department_name,
            c.approved_by::text AS approved_by, r.author_user_id::text AS author_user_id
       FROM hiring_candidates c
       JOIN hiring_requests r ON r.id = c.request_id
       LEFT JOIN org_departments d ON d.id = r.department_id
      WHERE c.id = $1`,
    [candidateId],
  );
}

export async function suggestOnboardingManagers(context: ICandidateContext): Promise<IManagerOption[]> {
  const [approvedBy, department, author] = await Promise.all([
    loadPeopleByUserIds(context.approved_by ? [context.approved_by] : []),
    loadDepartmentManagerPeople(context.department_id),
    loadPeopleByUserIds(context.author_user_id ? [context.author_user_id] : []),
  ]);
  const seen = new Set<string>();
  const options: IManagerOption[] = [];
  const push = (people: IOnboardingPerson[], reason: IManagerOption['reason']): void => {
    for (const person of people) {
      if (seen.has(person.user_id)) continue;
      seen.add(person.user_id);
      options.push({ ...person, reason });
    }
  };
  push(approvedBy, 'approved_by');
  push(department, 'department');
  push(author, 'author');
  return options;
}

/** Поиск по ФИО (от 2 символов), до 20 человек. */
export async function searchOnboardingPeople(term: string): Promise<IManagerOption[]> {
  const q = term.trim();
  if (q.length < 2) return [];
  const rows = await query<IOnboardingPerson>(
    `SELECT * FROM (${PERSON_SQL} AND COALESCE(e.full_name, up.full_name) ILIKE '%' || $1 || '%' ORDER BY up.id) people
      ORDER BY full_name
      LIMIT 20`,
    [q.replace(/[%_\\]/g, ch => `\\${ch}`)],
  );
  return rows.map(row => ({ ...row, reason: 'search' as const }));
}
