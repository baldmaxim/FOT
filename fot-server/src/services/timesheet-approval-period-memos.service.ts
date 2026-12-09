import { query } from '../config/postgres.js';
import { r2Service } from './r2.service.js';
import {
  APPROVAL_ATTACHMENT_ENTITY_TYPE,
  APPROVAL_ATTACHMENT_PURPOSE,
  compareApprovalAttachments,
  listApprovalPeriodAttachments,
  type IApprovalAttachment,
} from './timesheet-approval-attachments.service.js';

/**
 * Служебки табеля по периоду, а не по точной подаче: файл, прикреплённый к «1–15», виден в «Весь месяц»,
 * а прикреплённый к месяцу — в обеих половинах. Подачи одного владельца (отдел или личный табель
 * руководителя), пересекающие выбранный период. Только чтение.
 */

export interface IApprovalOwner {
  departmentId: string | null;
  managerEmployeeId: number | null;
}

export interface IPeriodApproval {
  id: number;
  start_date: string;
  end_date: string;
  status: string;
}

export async function findOverlappingOwnerApprovals(
  owner: IApprovalOwner,
  startDate: string,
  endDate: string,
): Promise<IPeriodApproval[]> {
  const personal = owner.managerEmployeeId != null;
  if (!personal && !owner.departmentId) return [];
  const rows = await query<{ id: number | string; start_date: string; end_date: string; status: string }>(
    `SELECT id, start_date::text AS start_date, end_date::text AS end_date, status
       FROM timesheet_approvals
      WHERE ${personal ? 'manager_employee_id = $1' : 'department_id = $1 AND manager_employee_id IS NULL'}
        AND daterange(start_date, end_date, '[]') && daterange($2::date, $3::date, '[]')
      ORDER BY start_date, end_date, id`,
    [personal ? owner.managerEmployeeId : owner.departmentId, startDate, endDate],
  );
  return rows.map(row => ({
    id: Number(row.id),
    start_date: String(row.start_date),
    end_date: String(row.end_date),
    status: String(row.status),
  }));
}

const mergeEmployees = (
  a: IApprovalAttachment['employees'],
  b: IApprovalAttachment['employees'],
): IApprovalAttachment['employees'] => {
  const byId = new Map((a ?? []).map(e => [e.employee_id, e] as const));
  for (const e of b ?? []) if (!byId.has(e.employee_id)) byId.set(e.employee_id, e);
  return [...byId.values()].sort((x, y) => String(x.employee_name ?? '').localeCompare(String(y.employee_name ?? '')));
};

/**
 * «Файлы табеля» всех подач периода одним списком. Каждая подача — прежним listApprovalPeriodAttachments
 * (служебка несёт свою подачу и deletable по ней), дубли по document_id сливаются: у файла корректировки,
 * попавшего в две подачи, объединяются дни и сотрудники.
 */
export async function listOverlappingPeriodAttachments(approvals: readonly IPeriodApproval[]): Promise<IApprovalAttachment[]> {
  if (approvals.length === 1) return listApprovalPeriodAttachments(approvals[0].id);
  const lists = await Promise.all(approvals.map(a => listApprovalPeriodAttachments(a.id)));
  const byDoc = new Map<number, IApprovalAttachment>();
  for (const list of lists) {
    for (const item of list) {
      const prev = byDoc.get(item.document_id);
      if (!prev) {
        byDoc.set(item.document_id, item);
        continue;
      }
      if (prev.kind === 'weekend_memo') continue;
      const workDates = [...new Set([...(prev.work_dates ?? []), ...(item.work_dates ?? [])])].sort();
      const employees = mergeEmployees(prev.employees, item.employees);
      const first = employees?.[0] ?? null;
      byDoc.set(item.document_id, {
        ...prev,
        sources: [...new Set([...(prev.sources ?? []), ...(item.sources ?? [])])],
        work_dates: workDates,
        work_date: workDates[0] ?? null,
        employees,
        employee_id: first?.employee_id ?? prev.employee_id ?? null,
        employee_name: first?.employee_name ?? prev.employee_name ?? null,
        employee_position: first?.employee_position ?? prev.employee_position ?? null,
        is_submitter_file: Boolean(prev.is_submitter_file || item.is_submitter_file),
      });
    }
  }
  return [...byDoc.values()].sort(compareApprovalAttachments);
}

export interface IApprovalMemoFile {
  approval_id: number;
  document_id: number;
  file_name: string;
  file_size: number;
  mime_type: string;
  r2_key: string;
  uploaded_by: string;
  uploaded_by_name: string | null;
  created_at: string;
}

/**
 * Служебки подач одним запросом — та же выборка, что у listApprovalAttachments (ссылка подачи → документ).
 * На ней стоят и счётчик на кнопке, и блок «Служебки», поэтому числа совпадают со списком.
 */
export async function listApprovalMemoFiles(approvalIds: readonly number[]): Promise<IApprovalMemoFile[]> {
  const ids = [...new Set(approvalIds)].filter(id => Number.isInteger(id) && id > 0).map(String);
  if (ids.length === 0) return [];
  const rows = await query<{
    entity_id: string; id: number | string; file_name: string; file_size: number | string; mime_type: string;
    r2_key: string; uploaded_by: string; uploaded_by_name: string | null; created_at: Date | string;
  }>(
    `SELECT DISTINCT ON (d.id)
            dl.entity_id, d.id, d.file_name, d.file_size, d.mime_type, d.r2_key, d.uploaded_by,
            up.full_name AS uploaded_by_name, d.created_at
       FROM document_links dl
       JOIN documents d ON d.id = dl.document_id
       LEFT JOIN user_profiles up ON up.id = d.uploaded_by
      WHERE dl.entity_type = $1 AND dl.purpose = $2 AND dl.entity_id = ANY($3::text[])
      ORDER BY d.id`,
    [APPROVAL_ATTACHMENT_ENTITY_TYPE, APPROVAL_ATTACHMENT_PURPOSE, ids],
  );
  return rows
    .map(row => ({
      approval_id: Number(row.entity_id),
      document_id: Number(row.id),
      file_name: String(row.file_name),
      file_size: Number(row.file_size),
      mime_type: String(row.mime_type),
      r2_key: String(row.r2_key),
      uploaded_by: String(row.uploaded_by),
      uploaded_by_name: row.uploaded_by_name ?? null,
      created_at: new Date(row.created_at).toISOString(),
    }))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.document_id - a.document_id);
}

/** Число служебок подач периода — длина того же списка, что в «Файлах табеля». */
export async function countPeriodMemos(approvals: readonly IPeriodApproval[]): Promise<number> {
  return (await listApprovalMemoFiles(approvals.map(a => a.id))).length;
}

export interface ITimesheetMemoGroup {
  approval_id: number;
  kind: 'department' | 'personal';
  /** Отдел — название; личный табель — ФИО руководителя. */
  owner_name: string | null;
  manager_employee_id: number | null;
  start_date: string;
  end_date: string;
  status: string;
  /** Чьи табели ведёт руководитель (сам, прямые подчинённые, «Только просмотр», состав подачи); у отдела — null. */
  employee_ids: number[] | null;
  files: IApprovalAttachment[];
}

const signMemo = async (file: IApprovalMemoFile, r2Enabled: boolean): Promise<IApprovalAttachment> => {
  const item: IApprovalAttachment = {
    document_id: file.document_id,
    file_name: file.file_name,
    file_size: file.file_size,
    mime_type: file.mime_type,
    r2_key: file.r2_key,
    uploaded_by: file.uploaded_by,
    uploaded_by_name: file.uploaded_by_name,
    created_at: file.created_at,
    // Без бирки «Служебка (выходные)»: в блоке «Служебки» других файлов нет, а место нужно имени —
    // служебки различаются датами в его конце.
    kind: 'weekend_memo',
    approval_id: file.approval_id,
  };
  if (!r2Enabled) return item;
  return {
    ...item,
    download_url: await r2Service.generateDownloadUrl(file.r2_key, file.file_name),
    preview_url: await r2Service.generateDownloadUrl(file.r2_key, file.file_name, 'inline'),
  };
};

/**
 * Блок «Служебки» (админ, кадровый админ): служебки подач отдела за период и личных табелей
 * руководителей, черновики включительно. Личная подача — только со служебками; её сотрудников фронт
 * сверяет со строками табеля. Только чтение, ничего не создаёт.
 */
export async function listTimesheetMemoGroups(params: {
  departmentId: string | null;
  startDate: string;
  endDate: string;
}): Promise<ITimesheetMemoGroup[]> {
  const { departmentId, startDate, endDate } = params;
  const departmentApprovals = departmentId
    ? await findOverlappingOwnerApprovals({ departmentId, managerEmployeeId: null }, startDate, endDate)
    : [];
  const personalRows = await query<{
    id: number | string; manager_employee_id: number | string; start_date: string; end_date: string;
    status: string; full_name: string | null;
  }>(
    `SELECT a.id, a.manager_employee_id, a.start_date::text AS start_date, a.end_date::text AS end_date,
            a.status, e.full_name
       FROM timesheet_approvals a
       LEFT JOIN employees e ON e.id = a.manager_employee_id
      WHERE a.manager_employee_id IS NOT NULL
        AND daterange(a.start_date, a.end_date, '[]') && daterange($1::date, $2::date, '[]')
        AND EXISTS (
          SELECT 1 FROM document_links dl
           WHERE dl.entity_type = $3 AND dl.purpose = $4 AND dl.entity_id = a.id::text
        )
      ORDER BY e.full_name, a.start_date, a.id`,
    [startDate, endDate, APPROVAL_ATTACHMENT_ENTITY_TYPE, APPROVAL_ATTACHMENT_PURPOSE],
  );

  const approvalIds = [...departmentApprovals.map(a => a.id), ...personalRows.map(r => Number(r.id))];
  const files = await listApprovalMemoFiles(approvalIds);
  if (files.length === 0) return [];

  const r2Enabled = await r2Service.isEnabledAsync();
  const signed = await Promise.all(files.map(f => signMemo(f, r2Enabled)));
  const filesByApproval = new Map<number, IApprovalAttachment[]>();
  for (const f of signed) {
    const list = filesByApproval.get(f.approval_id ?? 0) ?? [];
    list.push(f);
    filesByApproval.set(f.approval_id ?? 0, list);
  }

  const managerIds = [...new Set(personalRows.map(r => Number(r.manager_employee_id)))];
  const coverage = new Map<number, Set<number>>();
  const snapshot = new Map<number, Set<number>>();
  if (managerIds.length > 0) {
    // Действовал в периоде: назначен до его конца и не снят до его начала.
    const rows = await query<{ manager_id: number | string; employee_id: number | string }>(
      `SELECT manager_employee_id AS manager_id, subordinate_employee_id AS employee_id
         FROM employee_direct_reports
        WHERE manager_employee_id = ANY($1::bigint[])
          AND assigned_at::date <= $3::date
          AND (is_active OR (unassigned_at IS NOT NULL AND unassigned_at::date >= $2::date))
       UNION
       SELECT viewer_employee_id, employee_id
         FROM employee_timesheet_view_access
        WHERE viewer_employee_id = ANY($1::bigint[])`,
      [managerIds, startDate, endDate],
    );
    for (const row of rows) {
      const set = coverage.get(Number(row.manager_id)) ?? new Set<number>();
      set.add(Number(row.employee_id));
      coverage.set(Number(row.manager_id), set);
    }
    const snapRows = await query<{ approval_id: number | string; employee_id: number | string }>(
      `SELECT approval_id, employee_id FROM timesheet_approval_employees WHERE approval_id = ANY($1::bigint[])`,
      [personalRows.map(r => Number(r.id))],
    );
    for (const row of snapRows) {
      const set = snapshot.get(Number(row.approval_id)) ?? new Set<number>();
      set.add(Number(row.employee_id));
      snapshot.set(Number(row.approval_id), set);
    }
  }

  const departmentName = departmentId && departmentApprovals.some(a => filesByApproval.has(a.id))
    ? (await query<{ name: string | null }>(`SELECT name FROM org_departments WHERE id = $1`, [departmentId]))[0]?.name ?? null
    : null;

  const groups: ITimesheetMemoGroup[] = [];
  for (const a of departmentApprovals) {
    const list = filesByApproval.get(a.id);
    if (!list) continue;
    groups.push({
      approval_id: a.id, kind: 'department', owner_name: departmentName, manager_employee_id: null,
      start_date: a.start_date, end_date: a.end_date, status: a.status, employee_ids: null, files: list,
    });
  }
  for (const r of personalRows) {
    const id = Number(r.id);
    const list = filesByApproval.get(id);
    if (!list) continue;
    const managerId = Number(r.manager_employee_id);
    const employees = new Set<number>([managerId, ...(coverage.get(managerId) ?? []), ...(snapshot.get(id) ?? [])]);
    groups.push({
      approval_id: id, kind: 'personal', owner_name: r.full_name ?? null, manager_employee_id: managerId,
      start_date: String(r.start_date), end_date: String(r.end_date), status: String(r.status),
      employee_ids: [...employees].sort((x, y) => x - y), files: list,
    });
  }
  return groups;
}
