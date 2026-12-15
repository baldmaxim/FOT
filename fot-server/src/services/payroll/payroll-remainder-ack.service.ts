/**
 * Подтверждение 1С «Остаток к выплате» взят в ведомость «Премии» (POST /api/public/v1/payroll/remainder/ack, миграция
 * 394, решение пользователя 03.12.2026). 1С записала ведомость (ГУИД назначен), ещё не провела и присылает, какие остатки
 * взяла: сотрудник, остаток и content_hash из GET. ФОТ пересчитывает этих сотрудников так же, как для 1С (с воротами «К
 * выплате»), и принимает строку, только если хеш и остаток те же, что сейчас, и остаток к выплате (больше нуля).
 * Непринятые 1С из ведомости убирает или исправляет и подтверждает заново.
 *
 * «Блокировка премии» (миграция 420): решение — по строке без блока (diagnostics.open): остаток, взятый до блока, при
 * тех же суммах принимается — 1С проводит ровно взятое. Отказ показывает строку, которую 1С видит сейчас (заблокированную:
 * без суммы, payment_blocked), — новый остаток через ответ на подтверждение не уходит.
 *
 * Повтор того же подтверждения безопасен: строка той же ведомости перезаписывается, дата подтверждения остаётся прежней,
 * пока хеш тот же. Запись — после снимка расчёта: изменение между ними сделает подтверждение устаревшим (changed).
 */
import { query } from '../../config/postgres.js';
import { toCents } from './payroll-summary.attribution.js';
import { listPayrollRemainder, type IRemainderPage } from './payroll-remainder-1c.service.js';
import type { RemainderExportState } from './payroll-remainder-1c.rules.js';

/** Строк в одном подтверждении: пересчёт порции (≈ 20–30 с на 200). */
export const REMAINDER_ACK_MAX_ROWS = 200;

/**
 * Почему строка не принята: not_found — сотрудника нет в остатке месяца; already_counted — эта ведомость уже пришла в
 * ФОТ (подтверждать поздно, смотрите export_state); changed — остаток или его суммы изменились (в ответе — нынешние);
 * not_ready — платить по строке нельзя (reasons).
 */
export type RemainderAckRejectCode = 'not_found' | 'already_counted' | 'changed' | 'not_ready';

export interface IRemainderAckRow {
  employee_id: number;
  remainder: string;
  content_hash: string;
}

export interface IRemainderAckAccepted {
  employee_id: number;
  remainder: string;
  acked_at: string;
}

export interface IRemainderAckRejected {
  employee_id: number;
  code: RemainderAckRejectCode;
  /** Строка сейчас: остаток, причины, хеш и состояние (у not_found — null и пусто). */
  remainder: string | null;
  reasons: string[];
  content_hash: string | null;
  export_state: RemainderExportState | null;
}

export interface IRemainderAckResult {
  accepted: IRemainderAckAccepted[];
  rejected: IRemainderAckRejected[];
}

/** Строка к записи: что взято и суммы, из которых остаток (для экрана «Расчётов»). */
export interface IRemainderAckDecision {
  employee_id: number;
  remainder: string;
  net: string;
  paid: string;
  /** «ФСС в ЗП» (миграция 411). */
  fss: string;
  /** Удержания 1С, учтённые в остатке (миграция 413). */
  deductions_1c: string;
  content_hash: string;
}

/**
 * Решение по присланным строкам — по пересчёту с воротами «К выплате» (то, что видит 1С); у заблокированной (420) —
 * по строке без блока, а в отказе — заблокированная.
 */
export const decideRemainderAcks = (
  requested: readonly IRemainderAckRow[],
  page: IRemainderPage,
  docGuid: string,
): { accept: IRemainderAckDecision[]; rejected: IRemainderAckRejected[] } => {
  const rows = new Map(page.rows.map(row => [row.employee_id, row]));
  const accept: IRemainderAckDecision[] = [];
  const rejected: IRemainderAckRejected[] = [];
  for (const item of requested) {
    const row = rows.get(item.employee_id);
    const diag = page.diagnostics.get(item.employee_id);
    if (!row || !diag) {
      rejected.push({
        employee_id: item.employee_id, code: 'not_found', remainder: null, reasons: [], content_hash: null, export_state: null,
      });
      continue;
    }
    const now = {
      remainder: row.remainder, reasons: row.reasons, content_hash: row.content_hash, export_state: row.export_state,
    };
    const basis = diag.open ?? { ready: row.ready, remainder: row.remainder, content_hash: row.content_hash };
    const payable = basis.ready && basis.remainder !== null && toCents(basis.remainder) > 0 && diag.net !== null;
    if (row.counted_payouts.some(payout => payout.doc_guid === docGuid)) {
      rejected.push({ employee_id: item.employee_id, code: 'already_counted', ...now });
    } else if (basis.content_hash !== item.content_hash
      || (basis.remainder !== null && toCents(basis.remainder) !== toCents(item.remainder))) {
      rejected.push({ employee_id: item.employee_id, code: 'changed', ...now });
    } else if (!payable || basis.remainder === null) {
      rejected.push({ employee_id: item.employee_id, code: 'not_ready', ...now });
    } else {
      accept.push({
        employee_id: item.employee_id,
        remainder: basis.remainder,
        net: diag.net as string,
        paid: diag.paid,
        fss: diag.fss,
        deductions_1c: diag.deductions_1c,
        content_hash: basis.content_hash,
      });
    }
  }
  return { accept, rejected };
};

// Повтор той же ведомости с тем же хешем не сдвигает дату подтверждения.
const UPSERT_SQL = `
  INSERT INTO payroll_remainder_exports
         (employee_id, month, doc_guid, document_ref, remainder, net, paid, fss, deductions_1c, content_hash, data_api_key_id, acked_at)
  SELECT u.employee_id, $1::date, $2::uuid, $3, u.remainder, u.net, u.paid, u.fss, u.deductions_1c, u.content_hash, $4::uuid, now()
    FROM unnest($5::int[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[], $10::numeric[], $11::numeric[])
         AS u(employee_id, remainder, net, paid, content_hash, fss, deductions_1c)
  ON CONFLICT (employee_id, month, doc_guid) DO UPDATE
     SET document_ref = EXCLUDED.document_ref, remainder = EXCLUDED.remainder, net = EXCLUDED.net, paid = EXCLUDED.paid,
         fss = EXCLUDED.fss, deductions_1c = EXCLUDED.deductions_1c,
         data_api_key_id = EXCLUDED.data_api_key_id,
         acked_at = CASE WHEN payroll_remainder_exports.content_hash = EXCLUDED.content_hash
                         THEN payroll_remainder_exports.acked_at ELSE EXCLUDED.acked_at END,
         content_hash = EXCLUDED.content_hash
  RETURNING employee_id, to_char(acked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS acked_at`;

/** Подтвердить взятые остатки одной ведомости «Премии». */
export const ackRemainders = async (input: {
  month: string;
  docGuid: string;
  documentRef: string | null;
  rows: readonly IRemainderAckRow[];
  keyId: string | null;
}): Promise<IRemainderAckResult> => {
  const ids = input.rows.map(row => row.employee_id);
  const page = await listPayrollRemainder(
    { month: input.month, organizationInn: null, employeeIds: ids, afterId: null, limit: ids.length },
    { requireApproval: true },
  );
  const docGuid = input.docGuid.toLowerCase();
  const { accept, rejected } = decideRemainderAcks(input.rows, page, docGuid);
  const accepted: IRemainderAckAccepted[] = [];
  if (accept.length > 0) {
    const written = await query<{ employee_id: number; acked_at: string }>(UPSERT_SQL, [
      `${input.month}-01`,
      docGuid,
      input.documentRef,
      input.keyId,
      accept.map(row => row.employee_id),
      accept.map(row => row.remainder),
      accept.map(row => row.net),
      accept.map(row => row.paid),
      accept.map(row => row.content_hash),
      accept.map(row => row.fss),
      accept.map(row => row.deductions_1c),
    ]);
    const ackedAt = new Map(written.map(row => [Number(row.employee_id), row.acked_at]));
    for (const row of accept) {
      accepted.push({ employee_id: row.employee_id, remainder: row.remainder, acked_at: ackedAt.get(row.employee_id) ?? '' });
    }
  }
  return { accepted, rejected };
};
