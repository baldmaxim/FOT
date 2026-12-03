/**
 * «Снять — нет в 1С» в «Сверке с 1С» (миграция 395): ведомость API, которую 1С после полной повторной отправки месяца
 * (с даты «присланы с», обязательной) не присылала, хотя ведомости той же организации за месяц присылала, — снимается так же, как
 * отмена из 1С (cancelDoc): строки уходят из «Выплат на карту» и «Остатка», шапка и журнал остаются, выгрузка — со
 * снимком «до» (откат — тот же, что у выгрузок 1С). Состояние API — cancelled с источником fot: 1С пришлёт её той же
 * версией действующей — ведомость вернётся (restore). Право — canEditPayouts1c (контроллер).
 *
 * Транзакция под SET LOCAL fot.payout_writer = 'manual', блокировки по ГУИДу и номеру с датой — те же, что у приёма из 1С
 * и правки. Под блокировками всё проверяется заново: ревизия, которую видел пользователь, состояние, присылки.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import { getPool } from '../../config/postgres.js';
import { canonicalJson } from '../../utils/canonical-json.js';
import { cancelDoc, finishBatch, insertBatch } from './payroll-1c-payouts.api-cancel.js';
import { loadApiStates, loadDocsByGuid, payoutGuidLockKey, rowsOf, waitPayoutLocks } from './payroll-1c-payouts.api.store.js';
import { payoutNumberLockKey } from './payroll-1c-payouts.service.js';
import { reconcileToPayLines, toPayWarning } from './payroll-1c-payouts.to-pay.js';

export class PayoutMissingError extends Error {
  constructor(readonly status: 404 | 409, message: string) {
    super(message);
  }
}

const LOCK_TIMEOUT = '10s';
const PG_LOCK_NOT_AVAILABLE = '55P03';

const SINCE_SQL = `($2::date IS NULL OR r.received_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow')`;

interface IDocRow {
  id: string;
  guid: string | null;
  doc_number: string;
  doc_date: string;
  period_month: string;
  organization_inn: string;
  origin: string;
  revision: number;
}

const DOC_SQL = `SELECT d.id, d.doc_guid::text AS guid, d.doc_number, d.doc_date::text AS doc_date,
       to_char(d.period_month, 'YYYY-MM') AS period_month, d.organization_inn, d.origin, d.revision
  FROM payroll_1c_payout_documents d WHERE d.id = $1`;

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** Проверки под блокировками: ведомость та же, действует, из API, 1С её с даты не присылала, а организацию — присылала. */
const assertRemovable = async (
  client: PoolClient, doc: IDocRow, input: { expectedRevision: number; month: string; since: string | null },
): Promise<void> => {
  if (Number(doc.revision) !== input.expectedRevision) {
    throw new PayoutMissingError(409, 'Ведомость изменилась (пришла из 1С или её исправили) — обновите сверку');
  }
  if (doc.origin !== 'api' || doc.guid === null) {
    throw new PayoutMissingError(409, 'Ведомость не из API 1С — снять её можно только правкой в «Ведомостях 1С»');
  }
  if (doc.period_month !== input.month) throw new PayoutMissingError(409, 'Ведомость другого месяца — обновите сверку');
  if (input.since === null) {
    throw new PayoutMissingError(409, 'Укажите «Присланы с» — дату полной отправки месяца из 1С: снимается только то, чего 1С с неё не присылала');
  }
  const [sent] = await rowsOf<{ received_at: string }>(
    client,
    `SELECT to_char(r.received_at AT TIME ZONE 'Europe/Moscow', 'DD.MM.YYYY HH24:MI') AS received_at
       FROM payroll_1c_payout_api_receipts r
      WHERE r.doc_guid = $1::uuid AND NOT r.dry_run AND ${SINCE_SQL}
      ORDER BY r.received_at DESC LIMIT 1`,
    [doc.guid, input.since],
  );
  if (sent) throw new PayoutMissingError(409, `1С присылала эту ведомость ${sent.received_at} — она есть в 1С, снимать нельзя`);
  const [org] = await rowsOf<{ found: boolean }>(
    client,
    `SELECT EXISTS (SELECT 1 FROM payroll_1c_payout_api_receipts r
                     WHERE r.period_month = $1::date AND r.organization_inn = $3 AND NOT r.dry_run AND ${SINCE_SQL}) AS found`,
    [`${input.month}-01`, input.since, doc.organization_inn],
  );
  if (!org?.found) {
    throw new PayoutMissingError(409, '1С не присылала ведомости этой организации за месяц с этой даты — сначала полная отправка месяца из 1С');
  }
};

export interface IPayoutMissingResult {
  action: 'removed' | 'unchanged';
  revision: number;
  /** Возвращённые строки «ЗП к выплате». */
  warnings: string[];
}

export const removePayoutMissingIn1c = async (input: {
  documentId: number;
  expectedRevision: number;
  month: string;
  since: string | null;
  userId: string | null;
}): Promise<IPayoutMissingResult> => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL fot.payout_writer = 'manual'");
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const [pre] = await rowsOf<IDocRow>(client, DOC_SQL, [input.documentId]);
    if (!pre) throw new PayoutMissingError(404, 'Ведомость не найдена');
    await waitPayoutLocks(client, [
      ...(pre.guid ? [payoutGuidLockKey(pre.guid)] : []),
      payoutNumberLockKey(pre.doc_number, pre.doc_date),
    ]);
    const [doc] = await rowsOf<IDocRow>(client, `${DOC_SQL} FOR UPDATE OF d`, [input.documentId]);
    if (!doc) throw new PayoutMissingError(404, 'Ведомость не найдена');
    const guid = doc.guid ?? '';
    const state = doc.guid ? (await loadApiStates(client, [guid])).get(guid) : undefined;
    // Повтор (двойной клик, обрыв): уже снята в ФОТ той же ревизией — без изменений.
    if (state?.state === 'cancelled' && state.cancelSource === 'fot' && Number(doc.revision) === input.expectedRevision + 1) {
      await client.query('ROLLBACK');
      return { action: 'unchanged', revision: Number(doc.revision), warnings: [] };
    }
    await assertRemovable(client, doc, input);
    if (!state || state.state !== 'active') throw new PayoutMissingError(409, 'Ведомость уже снята — обновите сверку');
    const stored = (await loadDocsByGuid(client, [guid])).get(guid) ?? null;
    const batchId = randomUUID();
    const bodySha = sha256(canonicalJson({ op: 'missing_in_1c', document_id: input.documentId, revision: input.expectedRevision, since: input.since }));
    await insertBatch(client, { batchId, kind: 'cancel', keyId: null, bodySha });
    const change = await cancelDoc(client, {
      guid, version: state.version, state, stored, adopt: false, keyId: null, batchId, bodySha, cancelSource: 'fot',
      manual: { userId: input.userId },
    });
    const toPay = await reconcileToPayLines(client, { batchId, keyId: null, bodySha, manual: { userId: input.userId } });
    await finishBatch(client, batchId, [change]);
    await client.query('COMMIT');
    return { action: 'removed', revision: change.after.revision ?? Number(doc.revision), warnings: toPay.map(toPayWarning) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as { code?: string } | null)?.code === PG_LOCK_NOT_AVAILABLE) {
      throw new PayoutMissingError(409, 'Ведомость сейчас принимается из 1С — повторите через минуту');
    }
    throw error;
  } finally {
    client.release();
  }
};
