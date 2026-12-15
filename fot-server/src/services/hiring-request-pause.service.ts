/**
 * «Приостановлена» у заявки на поиск (миграция 417). Пауза — отдельный этап вне воронки: «Приостановить» запоминает
 * этап, дату (можно задним числом), кто приостановил (сотрудник) и причину; «Возобновить» возвращает на тот этап и
 * сдвигает дедлайн на длину паузы. Дни паузы не входят в «дни в работе» (счётчик на паузе стоит).
 */
import type { PoolClient } from 'pg';
import { query } from '../config/postgres.js';
import { parseIsoDateOnly } from '../utils/date.utils.js';
import { listDepartmentManagers } from './department-managers.service.js';

/** Этапы, с которых заявку можно приостановить: в работе и ещё не закрыта и не на доработке. */
export const PAUSABLE_STAGES = ['new', 'in_progress', 'interview', 'offer'] as const;

export class HiringPauseError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'HiringPauseError';
  }
}

/** 2026-12-01 → 01.12.2026 (для текста ленты и ошибок). */
export const formatRuDate = (iso: string): string => {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
};

export const isIsoDate = (value: unknown): value is string =>
  typeof value === 'string' && parseIsoDateOnly(value) !== null && value.trim() === value;

/**
 * «Дней в работе» заявки `r` без дней паузы. Счёт — как раньше (целые сутки от поступления в работу или пересдачи),
 * конец — закрытие, начало открытой паузы (полночь МСК её даты: счётчик стоит, не мигает по времени суток) или сейчас;
 * минус дни завершённых пауз этого окна (до пересдачи после доработки — не вычитаются).
 */
export const daysInWorkSql = (r: string): string => {
  const base = `COALESCE(${r}.reactivated_at, ${r}.created_at)`;
  return `GREATEST(0,
      EXTRACT(DAY FROM (COALESCE(
        ${r}.closed_at,
        (SELECT op.paused_on::timestamp AT TIME ZONE 'Europe/Moscow'
           FROM hiring_request_pauses op
          WHERE op.request_id = ${r}.id AND op.resumed_on IS NULL),
        NOW()) - ${base}))::int
      - COALESCE((SELECT SUM(p.resumed_on - p.paused_on)::int
                    FROM hiring_request_pauses p
                   WHERE p.request_id = ${r}.id AND p.resumed_on IS NOT NULL
                     AND p.paused_on >= (${base} AT TIME ZONE 'Europe/Moscow')::date), 0))`;
};

/** Открытая пауза заявки — для шапки, плашки и доски. */
export interface IOpenPause {
  from_stage: string;
  paused_on: string;
  paused_by_employee_id: number;
  paused_by_name: string | null;
  reason: string | null;
  /** Дней паузы на сегодня (МСК) — на столько уже сдвинут дедлайн. */
  paused_days: number;
  /** Дедлайн со сдвигом на паузу по сегодня; null — дедлайна нет. */
  effective_deadline: string | null;
}

export async function loadOpenPauses(requestIds: number[], today: string): Promise<Map<number, IOpenPause>> {
  const map = new Map<number, IOpenPause>();
  if (requestIds.length === 0) return map;
  const rows = await query<IOpenPause & { request_id: number }>(
    `SELECT p.request_id::int AS request_id, p.from_stage, to_char(p.paused_on, 'YYYY-MM-DD') AS paused_on,
            p.paused_by_employee_id, e.full_name AS paused_by_name, p.reason,
            GREATEST(0, $2::date - p.paused_on)::int AS paused_days,
            to_char(r.deadline + GREATEST(0, $2::date - p.paused_on), 'YYYY-MM-DD') AS effective_deadline
       FROM hiring_request_pauses p
       JOIN hiring_requests r ON r.id = p.request_id
       LEFT JOIN employees e ON e.id = p.paused_by_employee_id
      WHERE p.request_id = ANY($1::bigint[]) AND p.resumed_on IS NULL`,
    [requestIds, today],
  );
  for (const { request_id, ...pause } of rows) map.set(Number(request_id), { ...pause, paused_by_employee_id: Number(pause.paused_by_employee_id) });
  return map;
}

const insertEvent = (
  client: PoolClient,
  requestId: number,
  userId: string,
  kind: 'pause' | 'resume',
  body: string,
  fromStage: string,
  toStage: string,
) => client.query(
  `INSERT INTO hiring_request_events (request_id, author_user_id, kind, body, from_stage, to_stage)
   VALUES ($1,$2,$3,$4,$5,$6)`,
  [requestId, userId, kind, body, fromStage, toStage],
);

export interface IPauseInput {
  requestId: number;
  pausedOn: string;
  pausedByEmployeeId: number;
  reason: string | null;
  actorUserId: string;
  today: string;
}

export async function pauseRequestTx(client: PoolClient, input: IPauseInput): Promise<void> {
  const request = (await client.query<{ stage: string; base_date: string }>(
    `SELECT stage,
            to_char((COALESCE(reactivated_at, created_at) AT TIME ZONE 'Europe/Moscow')::date, 'YYYY-MM-DD') AS base_date
       FROM hiring_requests WHERE id = $1 FOR UPDATE`,
    [input.requestId],
  )).rows[0];
  if (!request) throw new HiringPauseError(404, 'Заявка не найдена');
  if (request.stage === 'paused') throw new HiringPauseError(409, 'Заявка уже приостановлена');
  if (!(PAUSABLE_STAGES as readonly string[]).includes(request.stage)) {
    throw new HiringPauseError(409, 'Приостановить можно заявку на этапах «Новая» — «Оффер»');
  }
  if (input.pausedOn > input.today) throw new HiringPauseError(400, 'Дата паузы не может быть позже сегодняшней');
  if (input.pausedOn < request.base_date) {
    throw new HiringPauseError(400, `Дата паузы — не раньше ${formatRuDate(request.base_date)} (заявка в работе с этой даты)`);
  }
  const lastResume = (await client.query<{ resumed_on: string | null }>(
    `SELECT to_char(MAX(resumed_on), 'YYYY-MM-DD') AS resumed_on FROM hiring_request_pauses WHERE request_id = $1`,
    [input.requestId],
  )).rows[0]?.resumed_on ?? null;
  if (lastResume && input.pausedOn < lastResume) {
    throw new HiringPauseError(400, `Дата паузы — не раньше ${formatRuDate(lastResume)} (прошлое возобновление)`);
  }
  const person = (await client.query<{ full_name: string | null }>(
    `SELECT full_name FROM employees WHERE id = $1`, [input.pausedByEmployeeId],
  )).rows[0];
  if (!person) throw new HiringPauseError(400, 'Сотрудник, приостановивший подбор, не найден');

  await client.query(
    `INSERT INTO hiring_request_pauses (request_id, from_stage, paused_on, paused_by_employee_id, reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [input.requestId, request.stage, input.pausedOn, input.pausedByEmployeeId, input.reason, input.actorUserId],
  );
  await client.query(`UPDATE hiring_requests SET stage = 'paused', updated_at = NOW() WHERE id = $1`, [input.requestId]);
  const body = [
    `Подбор приостановлен с ${formatRuDate(input.pausedOn)}`,
    `приостановил: ${person.full_name ?? `сотрудник #${input.pausedByEmployeeId}`}`,
    ...(input.reason ? [`причина: ${input.reason}`] : []),
  ].join(' · ');
  await insertEvent(client, input.requestId, input.actorUserId, 'pause', body, request.stage, 'paused');
}

export interface IResumeInput {
  requestId: number;
  resumedOn: string;
  actorUserId: string;
  today: string;
}

export interface IResumeResult {
  to_stage: string;
  paused_days: number;
  deadline_before: string | null;
  deadline_after: string | null;
}

export async function resumeRequestTx(client: PoolClient, input: IResumeInput): Promise<IResumeResult> {
  // Строка заявки под замком: второй клик ждёт первого и видит уже не «Приостановлена» — дедлайн дважды не сдвинется.
  const request = (await client.query<{ stage: string }>(
    `SELECT stage FROM hiring_requests WHERE id = $1 FOR UPDATE`, [input.requestId],
  )).rows[0];
  if (!request) throw new HiringPauseError(404, 'Заявка не найдена');
  if (request.stage !== 'paused') throw new HiringPauseError(409, 'Заявка не приостановлена');
  const pause = (await client.query<{ id: number; from_stage: string; paused_on: string }>(
    `SELECT id::int AS id, from_stage, to_char(paused_on, 'YYYY-MM-DD') AS paused_on
       FROM hiring_request_pauses WHERE request_id = $1 AND resumed_on IS NULL FOR UPDATE`,
    [input.requestId],
  )).rows[0];
  if (!pause) throw new HiringPauseError(409, 'У заявки нет открытой паузы');
  if (input.resumedOn > input.today) throw new HiringPauseError(400, 'Дата возобновления не может быть позже сегодняшней');
  if (input.resumedOn < pause.paused_on) {
    throw new HiringPauseError(400, `Дата возобновления — не раньше начала паузы ${formatRuDate(pause.paused_on)}`);
  }

  const shifted = (await client.query<{ paused_days: number; deadline_before: string | null; deadline_after: string | null }>(
    `UPDATE hiring_requests r
        SET stage = $2, deadline = r.deadline + ($3::date - $4::date), updated_at = NOW()
      WHERE r.id = $1
      RETURNING ($3::date - $4::date)::int AS paused_days,
                to_char(r.deadline - ($3::date - $4::date), 'YYYY-MM-DD') AS deadline_before,
                to_char(r.deadline, 'YYYY-MM-DD') AS deadline_after`,
    [input.requestId, pause.from_stage, input.resumedOn, pause.paused_on],
  )).rows[0];
  await client.query(
    `UPDATE hiring_request_pauses
        SET resumed_on = $2, resumed_by = $3, resumed_at = NOW(), deadline_before = $4, deadline_after = $5
      WHERE id = $1`,
    [pause.id, input.resumedOn, input.actorUserId, shifted.deadline_before, shifted.deadline_after],
  );
  const body = [
    `Подбор возобновлён с ${formatRuDate(input.resumedOn)} (пауза ${shifted.paused_days} дн.)`,
    ...(shifted.deadline_before && shifted.deadline_after && shifted.paused_days > 0
      ? [`дедлайн ${formatRuDate(shifted.deadline_before)} → ${formatRuDate(shifted.deadline_after)}`]
      : []),
  ].join(' · ');
  await insertEvent(client, input.requestId, input.actorUserId, 'resume', body, 'paused', pause.from_stage);
  return { to_stage: pause.from_stage, ...shifted };
}

// ===================== Кто приостановил: подсказки и поиск =====================

export type PausePersonReason = 'author' | 'department' | 'me' | 'search';

export interface IPausePerson {
  id: number;
  full_name: string | null;
  position: string | null;
  department: string | null;
  reason: PausePersonReason;
}

const PERSON_SQL = `
  SELECT e.id, e.full_name, p.name AS position, d.name AS department
    FROM employees e
    LEFT JOIN positions p ON p.id = e.position_id
    LEFT JOIN org_departments d ON d.id = e.org_department_id
   WHERE e.employment_status = 'active' AND e.is_archived = false`;

type PersonRow = Omit<IPausePerson, 'reason'>;

const loadPeople = async (ids: number[]): Promise<PersonRow[]> => (
  ids.length === 0 ? [] : query<PersonRow>(`${PERSON_SQL} AND e.id = ANY($1::int[]) ORDER BY e.full_name`, [ids])
);

/** Руководители отдела заявки; нет своих — ближайшего родителя (до 10 уровней). */
const departmentManagerIds = async (departmentId: string | null): Promise<number[]> => {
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
    const ids = managers.get(id) ?? [];
    if (ids.length > 0) return ids;
  }
  return [];
};

/** Подсказки: заказчик (автор заявки), руководители её отдела, сам пользователь — работающие, без повторов. */
export async function suggestPausePeople(
  request: { author_employee_id: number | null; department_id: string | null },
  actorEmployeeId: number | null,
): Promise<IPausePerson[]> {
  const [author, department, me] = await Promise.all([
    loadPeople(request.author_employee_id ? [Number(request.author_employee_id)] : []),
    departmentManagerIds(request.department_id).then(loadPeople),
    loadPeople(actorEmployeeId ? [actorEmployeeId] : []),
  ]);
  const seen = new Set<number>();
  const out: IPausePerson[] = [];
  const push = (people: PersonRow[], reason: PausePersonReason): void => {
    for (const person of people) {
      const id = Number(person.id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ ...person, id, reason });
    }
  };
  push(author, 'author');
  push(department, 'department');
  push(me, 'me');
  return out;
}

/** Поиск по ФИО среди работающих (от 2 символов), до 20 человек. */
export async function searchPausePeople(term: string): Promise<IPausePerson[]> {
  const q = term.trim();
  if (q.length < 2) return [];
  const rows = await query<PersonRow>(
    `${PERSON_SQL} AND e.full_name ILIKE '%' || $1 || '%' ORDER BY e.full_name LIMIT 20`,
    [q.replace(/[%_\\]/g, ch => `\\${ch}`)],
  );
  return rows.map(row => ({ ...row, id: Number(row.id), reason: 'search' as const }));
}
