import { queryOne } from '../config/postgres.js';

const toIso = (value: Date | string): string => (value instanceof Date ? value.toISOString() : String(value));

export interface ICorrectionSourceRequest {
  id: number;
  // Подача: заявление создаёт только сам сотрудник (leave-requests.controller → create).
  submitted_at: string;
  author_name: string | null;
  reviewed_at: string;
  reviewer_name: string | null;
}

/**
 * Согласованное заявление «Корректировка» или «Удалёнка», из которого получена
 * корректировка табеля, — для строк «Подано» и «Согласовано» в окне дня.
 *
 * Прямой ссылки нет: при согласовании объектная корректировка пишется с
 * source_id = id объекта (leave-requests.controller → upsertAttendanceAdjustment),
 * поэтому заявление ищем по сотруднику + дате + объекту. Легаси day-level
 * корректировки ссылаются точно: source_id = '<id заявления>:time_correction'.
 *
 * Строку показываем, только если корректировка сейчас совпадает с согласованным:
 *  • часы те же — иначе их поправили в табеле уже после согласования, и
 *    «Согласовано» рядом с другими часами вводило бы в заблуждение;
 *  • заявление согласовано не позже последней записи корректировки — согласование
 *    само пишет корректировку (допуск на разницу часов процесса и БД).
 * Из нескольких подходящих — последнее согласованное.
 */
/**
 * Связь корректировки `a` с согласованным заявлением `lr` — одно правило на окно дня и журнал кадров «Корректировки».
 */
export const SOURCE_REQUEST_JOIN_CONDITION = `lr.employee_id = a.employee_id
        AND lr.status = 'approved'
        AND lr.reviewed_at IS NOT NULL
        AND lr.reviewed_at <= a.updated_at + interval '1 minute'
        AND (
          (lr.request_type = 'time_correction'
           AND COALESCE(lr.correction_date, lr.start_date) = a.work_date
           AND lr.correction_hours IS NOT DISTINCT FROM a.hours_override
           AND ((a.source_type = 'manual_object' AND lr.correction_object_id::text = a.source_id)
             OR (a.source_type = 'leave_request' AND a.source_id = lr.id::text || ':time_correction')))
          OR
          (lr.request_type = 'remote' AND a.status = 'remote' AND a.source_type = 'leave_request'
           AND a.source_id = lr.id::text AND a.work_date BETWEEN lr.start_date AND lr.end_date)
            )`;

export async function loadCorrectionSourceRequest(
  adjustmentId: number,
): Promise<ICorrectionSourceRequest | null> {
  const row = await queryOne<{
    id: number | string;
    submitted_at: Date | string;
    author_name: string | null;
    reviewed_at: Date | string;
    reviewer_name: string | null;
  }>(
    `SELECT lr.id, lr.created_at AS submitted_at, e.full_name AS author_name,
            lr.reviewed_at, up.full_name AS reviewer_name
       FROM attendance_adjustments a
       JOIN leave_requests lr
         ON ${SOURCE_REQUEST_JOIN_CONDITION}
       LEFT JOIN employees e ON e.id = lr.employee_id
       LEFT JOIN user_profiles up ON up.id = lr.reviewer_id
      WHERE a.id = $1
      ORDER BY lr.reviewed_at DESC
      LIMIT 1`,
    [adjustmentId],
  );
  if (!row) return null;
  return {
    id: Number(row.id),
    submitted_at: toIso(row.submitted_at),
    author_name: row.author_name ?? null,
    reviewed_at: toIso(row.reviewed_at),
    reviewer_name: row.reviewer_name ?? null,
  };
}
