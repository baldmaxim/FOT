/**
 * Снятие ведомости и выгрузка со снимками «до» (миграции 379, 395) — общее для приёма из 1С (отмена, пометка удаления,
 * не проведена) и «Снять — нет в 1С» в «Сверке с 1С». Внутри транзакции под SET LOCAL fot.payout_writer.
 */
import type { PoolClient } from 'pg';

import type { IPayoutApiState, IStoredPayoutDoc } from './payroll-1c-payouts.api.rules.js';
import { saveApiState, snapshotDoc, writeApiJournal } from './payroll-1c-payouts.api.store.js';

/** Снимок одной ведомости в выгрузке: что было до и стало после — для отката. */
export interface IBatchChange {
  guid: string;
  document_id: number | null;
  action: string;
  before: { state: Record<string, unknown> | null; document: Record<string, unknown> | null; lines: Array<Record<string, unknown>> };
  after: { version: number; state: 'active' | 'cancelled'; api_hash: string | null; revision: number | null };
}

export type IPayoutApiStateRow = IPayoutApiState & { raw: Record<string, unknown> };

export const stateRow = (state: IPayoutApiStateRow | undefined): Record<string, unknown> | null => (state ? state.raw : null);

export const insertBatch = async (
  client: PoolClient, input: { batchId: string; kind: 'payouts' | 'cancel'; keyId: string | null; bodySha: string },
): Promise<void> => {
  await client.query(
    `INSERT INTO payroll_1c_payout_api_batches (batch_id, kind, data_api_key_id, body_sha256, changes)
     VALUES ($1::uuid, $2, $3::uuid, $4, '[]'::jsonb)`,
    [input.batchId, input.kind, input.keyId, input.bodySha],
  );
};

export const finishBatch = async (client: PoolClient, batchId: string, changes: readonly IBatchChange[]): Promise<void> => {
  await client.query('UPDATE payroll_1c_payout_api_batches SET changes = $2::jsonb WHERE batch_id = $1::uuid', [batchId, JSON.stringify(changes)]);
};

/**
 * Снятие ведомости версией version (отмена из 1С, ведомость с пометкой удаления / непроведённая в XML или «Снять — нет в
 * 1С»): строки удаляются — суммы уходят из «Выплат на карту» и «Остатка», шапка и журнал остаются, состояние API —
 * cancelled с источником (1c / fot). Ведомости в ФОТ нет — только состояние (надгробие: поздняя отправка этой версии её
 * не создаст). adopt — ведомость из файла переходит под API (ГУИД из 1С, origin api; прежняя шапка — в журнале и снимке
 * для отката) и снимается. manual — снял пользователь: журнал с источником manual и автором.
 */
export const cancelDoc = async (client: PoolClient, input: {
  guid: string;
  version: number;
  state: IPayoutApiStateRow | undefined;
  stored: IStoredPayoutDoc | null;
  adopt: boolean;
  keyId: string | null;
  batchId: string;
  bodySha: string;
  cancelSource?: '1c' | 'fot';
  manual?: { userId: string | null };
}): Promise<IBatchChange> => {
  const { guid, version, state, stored, adopt } = input;
  let previous: Awaited<ReturnType<typeof snapshotDoc>> = null;
  let revision: number | null = null;
  if (stored && (stored.lines > 0 || adopt)) {
    previous = await snapshotDoc(client, stored.id);
    const revisionBefore = Number(previous?.header.revision ?? 0);
    await client.query('DELETE FROM payroll_1c_payout_lines WHERE document_id = $1', [stored.id]);
    await client.query(
      adopt
        ? `UPDATE payroll_1c_payout_documents SET doc_guid = $2::uuid, origin = 'api', revision = revision + 1, updated_at = now(),
             updated_by = NULL WHERE id = $1`
        : 'UPDATE payroll_1c_payout_documents SET revision = revision + 1, updated_at = now(), updated_by = NULL WHERE id = $1',
      adopt ? [stored.id, guid] : [stored.id],
    );
    await writeApiJournal(client, {
      documentId: stored.id, action: 'cancel', revisionBefore,
      contentHashBefore: String(previous?.header.content_hash), contentHashAfter: String(previous?.header.content_hash),
      previousHeader: adopt ? previous?.header ?? null : null, previousLines: previous?.lines ?? [], bodySha256: input.bodySha,
      targets: [], amountsCents: new Map(), keyId: input.keyId, batchId: input.batchId, manual: input.manual,
    });
    revision = revisionBefore + 1;
  }
  await saveApiState(client, {
    guid, version, state: 'cancelled', apiHash: state?.apiHash ?? null, documentId: stored?.id ?? null, keyId: input.keyId,
    cancelSource: input.cancelSource ?? '1c',
  });
  return {
    guid, document_id: stored?.id ?? null, action: 'cancel',
    before: { state: stateRow(state), document: previous?.header ?? null, lines: previous?.lines ?? [] },
    after: { version, state: 'cancelled', api_hash: state?.apiHash ?? null, revision },
  };
};
