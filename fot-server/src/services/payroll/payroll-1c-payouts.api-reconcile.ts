/**
 * «Сверка с 1С» за месяц (миграция 395): журнал приёма против ведомостей ФОТ. Чтение, без записи; правила —
 * payroll-1c-payouts.api-reconcile.rules.ts. «Присланы с» — дата полной повторной отправки месяца из 1С (МСК): присылки
 * раньше неё не учитываются, ведомость, которую 1С с неё не присылала, — «1С не прислала».
 */
import { query } from '../../config/postgres.js';
import {
  buildPayoutReconcile,
  summarizePayoutReconcile,
  type IPayoutReconcileRow,
  type IPayoutReconcileSummary,
  type IReconcileApiState,
  type IReconcileFotDoc,
  type IReconcileReceipt,
} from './payroll-1c-payouts.api-reconcile.rules.js';
import type { PayoutOrigin } from './payroll-1c-payouts.journal.js';

export interface IPayoutReconcileResult {
  month: string;
  since: string | null;
  summary: IPayoutReconcileSummary;
  rows: IPayoutReconcileRow[];
}

/** Копейки ключа строки «ФИО|копейки|№» — как payoutLineKeyCents. */
const LINE_KEY_CENTS_RE = '\\|(\\d{1,12})\\|\\d+$';

/** Начало дня «присланы с» по МСК; null — весь журнал. param — номер параметра с датой. */
const sinceSql = (param: string): string => (
  `(${param}::date IS NULL OR r.received_at >= (${param}::date)::timestamp AT TIME ZONE 'Europe/Moscow')`
);

/** Метка времени ISO 8601 в UTC («…Z»): разбирает любой браузер, строки сравниваются по порядку. */
const ISO_SQL = (expr: string): string => `to_char(${expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const cents = (value: string | null): number | null => (value === null ? null : Math.round(Number(value) * 100));

interface IReceiptRow {
  guid: string; received_at: string; kind: 'payouts' | 'cancel'; doc_number: string | null; doc_date: string | null;
  period_month: string | null; organization_inn: string | null; payment_method: string | null; version: string | null;
  inactive_reason: string | null; total_1c: string | null; lines_1c: number | null; lines_sum_1c: string | null;
  result: string; message: string | null;
}

interface IDocRow {
  id: string; guid: string | null; doc_number: string; doc_date: string; period_month: string; organization_inn: string;
  source_doc_number: string | null; source_doc_date: string | null; source_organization_inn: string | null;
  payment_method: string; origin: PayoutOrigin; revision: number; total_amount: string;
  st_version: string | null; st_state: 'active' | 'cancelled' | null; st_cancel_source: '1c' | 'fot' | null;
  lines: number; lines_amount: string; lines_1c: number; key_amount: string; key_unknown: number; added: number;
  edited: number; superseded: number;
}

const stateOf = (version: string | null, state: 'active' | 'cancelled' | null, source: '1c' | 'fot' | null): IReconcileApiState | null => (
  version === null || state === null ? null : { version: Number(version), state, cancelSource: source }
);

/** Последняя присылка (не dry_run) каждой ведомости месяца: присланной за месяц или лежащей в ФОТ этого месяца. */
const loadReceipts = async (month: string, since: string | null): Promise<IReconcileReceipt[]> => {
  const rows = await query<IReceiptRow>(
    `WITH guids AS (
       SELECT r.doc_guid FROM payroll_1c_payout_api_receipts r
        WHERE r.period_month = $1::date AND NOT r.dry_run AND r.doc_guid IS NOT NULL AND ${sinceSql('$2')}
       UNION
       SELECT d.doc_guid FROM payroll_1c_payout_documents d WHERE d.period_month = $1::date AND d.doc_guid IS NOT NULL
     )
     SELECT DISTINCT ON (r.doc_guid)
            r.doc_guid::text AS guid, ${ISO_SQL('r.received_at')} AS received_at, r.kind, r.doc_number, r.doc_date::text AS doc_date,
            to_char(r.period_month, 'YYYY-MM') AS period_month, r.organization_inn, r.payment_method, r.version::text AS version,
            r.inactive_reason, r.total_1c::text AS total_1c, r.lines_1c, r.lines_sum_1c::text AS lines_sum_1c, r.result, r.message
       FROM payroll_1c_payout_api_receipts r
       JOIN guids g ON g.doc_guid = r.doc_guid
      WHERE NOT r.dry_run AND ${sinceSql('$2')}
      ORDER BY r.doc_guid, r.received_at DESC, r.id DESC`,
    [`${month}-01`, since],
  );
  return rows.map(row => ({
    guid: row.guid, receivedAt: row.received_at, kind: row.kind, docNumber: row.doc_number, docDate: row.doc_date,
    periodMonth: row.period_month, organizationInn: row.organization_inn, paymentMethod: row.payment_method,
    version: row.version === null ? null : Number(row.version), inactiveReason: row.inactive_reason,
    totalCents: cents(row.total_1c), lines: row.lines_1c, linesCents: cents(row.lines_sum_1c), result: row.result, message: row.message,
  }));
};

/**
 * Ведомости ФОТ месяца, присланные под другим месяцем (по ГУИДу) и ведомости не из API с номером и датой присланной
 * (в том числе прежними, до правки 388); строки 1С — не добавленные в ФОТ.
 */
const loadDocs = async (month: string, receipts: readonly IReconcileReceipt[]): Promise<IReconcileFotDoc[]> => {
  const numbered = receipts.filter(receipt => receipt.organizationInn && receipt.docNumber && receipt.docDate);
  const rows = await query<IDocRow>(
    `SELECT d.id, d.doc_guid::text AS guid, d.doc_number, d.doc_date::text AS doc_date, to_char(d.period_month, 'YYYY-MM') AS period_month,
            d.organization_inn, d.source_doc_number, d.source_doc_date::text AS source_doc_date, d.source_organization_inn, d.payment_method, d.origin, d.revision, d.total_amount::text AS total_amount,
            st.version::text AS st_version, st.state AS st_state, st.cancel_source AS st_cancel_source,
            agg.lines, agg.lines_amount, agg.lines_1c, agg.key_amount, agg.key_unknown, agg.added, agg.edited,
            (SELECT count(*) FROM payroll_1c_payout_to_pay_superseded s WHERE s.document_id = d.id)::int AS superseded
       FROM payroll_1c_payout_documents d
       LEFT JOIN payroll_1c_payout_api_states st ON st.document_id = d.id
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS lines,
               COALESCE(sum(l.amount), 0)::text AS lines_amount,
               count(*) FILTER (WHERE l.resolution IS DISTINCT FROM 'added')::int AS lines_1c,
               COALESCE(sum(k.cents) FILTER (WHERE l.resolution IS DISTINCT FROM 'added'), 0)::text AS key_amount,
               count(*) FILTER (WHERE l.resolution IS DISTINCT FROM 'added' AND k.cents IS NULL)::int AS key_unknown,
               count(*) FILTER (WHERE l.resolution = 'added')::int AS added,
               count(*) FILTER (WHERE l.resolution IS DISTINCT FROM 'added' AND k.cents IS NOT NULL
                                  AND round(l.amount * 100)::bigint <> k.cents)::int AS edited
          FROM payroll_1c_payout_lines l
         CROSS JOIN LATERAL (SELECT (substring(l.line_key FROM $3::text))::bigint AS cents) k
         WHERE l.document_id = d.id
      ) agg
      WHERE d.period_month = $1::date OR d.doc_guid = ANY($2::uuid[])
         OR (d.origin <> 'api' AND EXISTS (
               SELECT 1 FROM unnest($4::text[], $5::text[], $6::date[]) AS q(inn, num, dt)
                WHERE (d.organization_inn = q.inn AND d.doc_number = q.num AND d.doc_date = q.dt)
                   OR (COALESCE(d.source_organization_inn, d.organization_inn) = q.inn AND d.source_doc_number = q.num
                       AND d.source_doc_date = q.dt)))`,
    [`${month}-01`, receipts.map(receipt => receipt.guid), LINE_KEY_CENTS_RE,
      numbered.map(receipt => receipt.organizationInn), numbered.map(receipt => receipt.docNumber), numbered.map(receipt => receipt.docDate)],
  );
  return rows.map(row => ({
    id: Number(row.id), guid: row.guid, docNumber: row.doc_number, docDate: row.doc_date, periodMonth: row.period_month,
    sourceDocNumber: row.source_doc_number, sourceDocDate: row.source_doc_date, sourceOrganizationInn: row.source_organization_inn,
    organizationInn: row.organization_inn, paymentMethod: row.payment_method, origin: row.origin, revision: Number(row.revision),
    apiState: stateOf(row.st_version, row.st_state, row.st_cancel_source),
    totalCents: cents(row.total_amount) ?? 0, lines: row.lines, linesCents: cents(row.lines_amount) ?? 0, lines1c: row.lines_1c,
    keyCents: row.key_unknown > 0 ? null : Number(row.key_amount), addedLines: row.added, editedLines: row.edited,
    supersededLines: row.superseded,
  }));
};

/** Состояния API по ГУИДам присылок — у ведомостей, которых в ФОТ нет (надгробие отмены). */
const loadStates = async (guids: readonly string[]): Promise<Map<string, IReconcileApiState>> => {
  if (guids.length === 0) return new Map();
  const rows = await query<{ guid: string; version: string; state: 'active' | 'cancelled'; cancel_source: '1c' | 'fot' | null }>(
    `SELECT doc_guid::text AS guid, version::text AS version, state, cancel_source
       FROM payroll_1c_payout_api_states WHERE doc_guid = ANY($1::uuid[])`,
    [guids],
  );
  return new Map(rows.map(row => [row.guid, stateOf(row.version, row.state, row.cancel_source) as IReconcileApiState]));
};

/** ИНН организаций, ведомости которых 1С присылала за месяц (не dry_run) с даты «присланы с». */
export const loadSentOrganizations = async (month: string, since: string | null): Promise<Set<string>> => {
  const rows = await query<{ inn: string }>(
    `SELECT DISTINCT r.organization_inn AS inn FROM payroll_1c_payout_api_receipts r
      WHERE r.period_month = $1::date AND NOT r.dry_run AND r.organization_inn IS NOT NULL AND ${sinceSql('$2')}`,
    [`${month}-01`, since],
  );
  return new Set(rows.map(row => row.inn));
};

export const reconcilePayoutMonth = async (input: { month: string; since: string | null }): Promise<IPayoutReconcileResult> => {
  const receipts = await loadReceipts(input.month, input.since);
  const guids = receipts.map(receipt => receipt.guid);
  const [docs, states, sentInns, parse] = await Promise.all([
    loadDocs(input.month, receipts),
    loadStates(guids),
    loadSentOrganizations(input.month, input.since),
    query<{ count: number; last_at: string | null }>(
      `SELECT count(*)::int AS count, ${ISO_SQL('max(r.received_at)')} AS last_at FROM payroll_1c_payout_api_receipts r
        WHERE r.result = 'invalid' AND NOT r.dry_run AND ${sinceSql('$1')}`,
      [input.since],
    ),
  ]);
  const rows = buildPayoutReconcile({ receipts, docs, states, sentInns, since: input.since, month: input.month });
  const summary = summarizePayoutReconcile(rows, { parseErrors: parse[0]?.count ?? 0, lastParseErrorAt: parse[0]?.last_at ?? null });
  return { month: input.month, since: input.since, summary, rows };
};
