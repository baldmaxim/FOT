/**
 * Диагностика адресатов «Новое заявление» (ТОЛЬКО ЧТЕНИЕ): для решённых заявлений с даты
 * --from прогоняет resolveLeaveDecisionRecipients({ employeeId, requestType }) и сверяет с тем,
 * кто заявление на самом деле решил (leave_requests.reviewer_id). Печатает: всего, сколько
 * решивших среди адресатов, сколько «ничьих» (структура пуста; список из system_settings
 * или --unowned), и остаток — заявление, тип, решивший, догадка о причине.
 *
 * Отказывается работать, если сессия не read-only (SHOW transaction_read_only <> on).
 * Решения не пишет: все запросы — SELECT.
 *
 *   npx tsx scripts/check-leave-notify-recipients.ts [--from 2026-11-01] [--unowned 2502,148]
 */

const argValue = (name: string): string | null => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
};

const load = async <T>(path: string): Promise<T> => {
  const module = await import(path) as Record<string, unknown> & { default?: Record<string, unknown> };
  return { ...(module.default ?? {}), ...module } as T;
};

interface IRequestRow {
  id: number;
  employee_id: number;
  request_type: string;
  status: string;
  reviewer_id: string;
}

interface IReviewerRow {
  id: string;
  employee_id: number | null;
  is_approved: boolean | null;
  role_code: string | null;
  is_admin: boolean | null;
  all_departments_scope: boolean | null;
  employment_status: string | null;
  is_archived: boolean | null;
  full_name: string | null;
  org_department_id: string | null;
}

async function main(): Promise<void> {
  const from = argValue('--from') ?? '2026-11-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Error('--from: ожидается YYYY-MM-DD');
  const unownedArg = argValue('--unowned');
  const unownedOverride = unownedArg
    ? unownedArg.split(/[\s,;]+/).map(Number).filter(id => Number.isInteger(id) && id > 0)
    : undefined;

  const pg = await load<typeof import('../src/config/postgres.js')>('../src/config/postgres.js');
  const decision = await load<typeof import('../src/services/leave-request-decision.service.js')>(
    '../src/services/leave-request-decision.service.js');
  const weekend = await load<typeof import('../src/services/weekend-approval-assignments.service.js')>(
    '../src/services/weekend-approval-assignments.service.js');

  try {
    const ro = await pg.queryOne<{ transaction_read_only: string }>('SHOW transaction_read_only');
    if (ro?.transaction_read_only !== 'on') {
      throw new Error(`Сессия не read-only (transaction_read_only=${ro?.transaction_read_only ?? '?'}) — прерываю`);
    }

    const setting = await pg.queryOne<{ value: string | null }>(
      'SELECT value FROM system_settings WHERE key = $1',
      [decision.LEAVE_UNOWNED_NOTIFY_SETTING_KEY],
    );

    const requests = await pg.query<IRequestRow>(
      `SELECT id, employee_id, request_type, status, reviewer_id::text AS reviewer_id
         FROM leave_requests
        WHERE created_at >= $1::date
          AND reviewer_id IS NOT NULL
        ORDER BY id`,
      [from],
    );

    const reviewerRows = await pg.query<IReviewerRow>(
      `SELECT up.id::text AS id, up.employee_id, up.is_approved,
              sr.code AS role_code, sr.is_admin, sr.all_departments_scope,
              e.employment_status, e.is_archived, e.org_department_id::text AS org_department_id,
              COALESCE(e.full_name, up.full_name) AS full_name
         FROM user_profiles up
         LEFT JOIN system_roles sr ON sr.id = up.system_role_id
         LEFT JOIN employees e ON e.id = up.employee_id
        WHERE up.id = ANY($1::uuid[])`,
      [[...new Set(requests.map(r => r.reviewer_id))]],
    );
    const reviewers = new Map(reviewerRows.map(r => [r.id, r]));

    // Один резолв на пару «сотрудник + тип», скоуп решающих — общий на весь прогон.
    const scopeCache = new Map<string, Promise<import('../src/services/leave-request-decision.service.js').IViewerDecisionScope>>();
    const byPair = new Map<string, import('../src/services/leave-request-decision.service.js').ILeaveDecisionRecipients>();
    const started = Date.now();
    let skippedErrors = 0;
    for (const request of requests) {
      const key = `${request.employee_id}|${request.request_type}`;
      if (byPair.has(key)) continue;
      const result = await decision.resolveLeaveDecisionRecipients(
        { employeeId: Number(request.employee_id), requestType: String(request.request_type) },
        { scopeCache, unownedEmployeeIds: unownedOverride },
      );
      skippedErrors += result.skippedErrors;
      byPair.set(key, result);
      if (byPair.size % 100 === 0) {
        console.error(`… ${byPair.size} пар за ${Math.round((Date.now() - started) / 1000)} с`);
      }
    }

    const candidatesCache = new Map<number, Set<number>>();
    const structuralOf = async (employeeId: number): Promise<Set<number>> => {
      let set = candidatesCache.get(employeeId);
      if (!set) {
        set = new Set(await decision.listStructuralDecisionCandidates(employeeId));
        candidatesCache.set(employeeId, set);
      }
      return set;
    };

    let hits = 0;
    let unowned = 0;
    let unownedHits = 0;
    let empty = 0;
    const residual: Array<{ id: number; type: string; reviewer: string; reason: string }> = [];
    for (const request of requests) {
      const result = byPair.get(`${request.employee_id}|${request.request_type}`)!;
      const isUnowned = result.usedFallback || result.userIds.length === 0;
      if (isUnowned) unowned++;
      if (result.userIds.length === 0) empty++;
      if (result.userIds.includes(request.reviewer_id)) {
        hits++;
        if (result.usedFallback) unownedHits++;
        continue;
      }

      const reviewer = reviewers.get(request.reviewer_id);
      const reviewerEmployeeId = reviewer?.employee_id != null ? Number(reviewer.employee_id) : null;
      const reasons: string[] = [];
      if (!reviewer) {
        reasons.push('учётки решившего нет');
      } else if (reviewerEmployeeId == null) {
        reasons.push('учётка без сотрудника');
      } else if (reviewer.is_approved !== true || reviewer.is_archived === true || reviewer.employment_status !== 'active') {
        reasons.push(`решивший сейчас не активен (${reviewer.employment_status ?? '?'})`);
      } else if (reviewerEmployeeId === Number(request.employee_id)) {
        reasons.push('решил сам себе');
      } else if ((await structuralOf(Number(request.employee_id))).has(reviewerEmployeeId)) {
        reasons.push('в структуре, но права по типу нет (маршрут/скоуп)');
      } else if (reviewer.is_admin || reviewer.all_departments_scope) {
        reasons.push(`${reviewer.is_admin ? 'админ' : 'кадровый админ'} без структурной связи`);
      } else {
        reasons.push('нет структурной связи (снята позже?)');
      }
      if (request.request_type === 'work' && reviewerEmployeeId != null) {
        const employee = await pg.queryOne<{ org_department_id: string | null }>(
          'SELECT org_department_id::text AS org_department_id FROM employees WHERE id = $1',
          [request.employee_id],
        );
        const responsible = await weekend.resolveResponsibleEmployeeForTarget(
          Number(request.employee_id), employee?.org_department_id ?? null,
        );
        if (responsible === reviewerEmployeeId) reasons.push('ответственный за выходные');
      }
      if (isUnowned) reasons.push(result.usedFallback ? 'ничьё: адресаты — список «ничьих»' : 'ничьё: адресатов нет');
      residual.push({
        id: Number(request.id),
        type: String(request.request_type),
        reviewer: reviewer?.full_name ?? request.reviewer_id,
        reason: reasons.join('; '),
      });
    }

    const countBy = <K extends string>(items: Array<Record<K, string>>, field: K): Record<string, number> => {
      const counts: Record<string, number> = {};
      for (const item of items) counts[item[field]] = (counts[item[field]] ?? 0) + 1;
      return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]));
    };

    console.log(JSON.stringify({
      from,
      unowned_setting: setting ? (setting.value ?? '') : null,
      unowned_override: unownedOverride ?? null,
      requests_total: requests.length,
      pairs_resolved: byPair.size,
      skipped_errors: skippedErrors,
      reviewer_in_recipients: hits,
      unowned_requests: unowned,
      unowned_reviewer_in_fallback: unownedHits,
      no_recipients_at_all: empty,
      residual_total: residual.length,
      residual_by_reason: countBy(residual, 'reason'),
      residual_by_reviewer: countBy(residual, 'reviewer'),
      residual_by_type: countBy(residual, 'type'),
      residual,
      seconds: Math.round((Date.now() - started) / 1000),
    }, null, 2));
  } finally {
    await pg.closeDb();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
