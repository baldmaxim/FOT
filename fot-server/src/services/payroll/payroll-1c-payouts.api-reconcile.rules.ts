/**
 * «Сверка с 1С» за месяц (миграция 395) — чистые правила: последняя присылка каждой ведомости из журнала приёма против
 * ведомости в ФОТ. Совпадает — версия, состояние (действует / снята), итог, число и сумма строк 1С. Ведомость ФОТ, которую
 * 1С с даты «присланы с» не присылала, — «1С не прислала» (снять — «Снять — нет в 1С»), если 1С вообще присылала ведомости
 * этой организации за месяц; иначе — «не по API». Деньги — копейками, на выход — рублями строкой.
 */
import type { PayoutOrigin } from './payroll-1c-payouts.journal.js';

export type PayoutReconcileStatus = 'ok' | 'not_accepted' | 'differs' | 'missing_in_1c' | 'removed' | 'replaced' | 'not_api';

/** Порядок на экране: сначала то, что надо разобрать. */
export const RECONCILE_STATUS_ORDER: readonly PayoutReconcileStatus[] = [
  'not_accepted', 'differs', 'missing_in_1c', 'ok', 'removed', 'replaced', 'not_api',
];

/** Ответы ФОТ, после которых ведомость в ФОТ должна совпасть с присланной. Прочие (409, 400, busy…) — не принята. */
const ACCEPTED_RESULTS: ReadonlySet<string> = new Set([
  'new', 'replace', 'restore', 'adopted', 'unchanged', 'stale', 'already_loaded', 'cancelled',
]);

/** Последняя присылка ведомости (не dry_run) из журнала приёма. */
export interface IReconcileReceipt {
  guid: string;
  receivedAt: string;
  kind: 'payouts' | 'cancel';
  docNumber: string | null;
  docDate: string | null;
  /** YYYY-MM; у отмены — null. */
  periodMonth: string | null;
  organizationInn: string | null;
  paymentMethod: string | null;
  version: number | null;
  inactiveReason: string | null;
  totalCents: number | null;
  lines: number | null;
  linesCents: number | null;
  result: string;
  message: string | null;
}

/** Состояние ведомости API в ФОТ (payroll_1c_payout_api_states). */
export interface IReconcileApiState {
  version: number;
  state: 'active' | 'cancelled';
  cancelSource: '1c' | 'fot' | null;
}

/** Ведомость ФОТ: строки 1С — не добавленные в ФОТ; их сумма по ключу строки — как прислала 1С. */
export interface IReconcileFotDoc {
  id: number;
  guid: string | null;
  docNumber: string;
  docDate: string;
  /** Номер, дата и организация до правки в «Ведомостях 1С» (388) — по ним 1С находит ведомость не из API. */
  sourceDocNumber?: string | null;
  sourceDocDate?: string | null;
  sourceOrganizationInn?: string | null;
  periodMonth: string;
  organizationInn: string;
  paymentMethod: string;
  origin: PayoutOrigin;
  revision: number;
  apiState: IReconcileApiState | null;
  totalCents: number;
  lines: number;
  linesCents: number;
  /** Строки 1С (не добавленные в ФОТ). */
  lines1c: number;
  /** Σ сумм строк 1С по ключу «ФИО|копейки|№»; null — у части строк ключ другого вида. */
  keyCents: number | null;
  addedLines: number;
  /** Строки 1С, сумму которых исправили в ФОТ. */
  editedLines: number;
  /** Строки «ЗП к выплате», снятые ведомостями API. */
  supersededLines: number;
}

export interface IPayoutReconcileRow {
  status: PayoutReconcileStatus;
  /** Отличия и пояснения словами. */
  note: string;
  guid: string | null;
  doc_number: string;
  doc_date: string | null;
  /** Период регистрации YYYY-MM. */
  period_month: string | null;
  payment_method: string | null;
  organization_inn: string | null;
  version_1c: string | null;
  version_fot: string | null;
  /** Состояние в 1С по последней присылке: active, deletion_mark, unposted, cancel. */
  state_1c: string | null;
  state_fot: 'active' | 'cancelled' | null;
  total_1c: string | null;
  total_fot: string | null;
  lines_1c: number | null;
  lines_fot: number | null;
  lines_amount_1c: string | null;
  lines_amount_fot: string | null;
  received_at: string | null;
  /** Ответ ФОТ на последнюю присылку. */
  result: string | null;
  document_id: number | null;
  revision: number | null;
  origin: PayoutOrigin | null;
  /** Можно снять «нет в 1С» (право — отдельно). */
  removable: boolean;
}

export interface IPayoutReconcileSummary {
  /** 1С прислала действующими (последняя присылка). */
  sent: number;
  sent_amount: string;
  /** 1С прислала с пометкой удаления, непроведёнными или отменила. */
  sent_inactive: number;
  /** Действующие в ФОТ, кроме «не по API» и заменённых «ЗП к выплате», — их число и сумма должны сойтись с 1С. */
  fot: number;
  fot_amount: string;
  /** Не по API (ведомости бригад, «ЗП к выплате», организации, которые 1С не присылала). */
  not_api: number;
  not_api_amount: string;
  statuses: Record<PayoutReconcileStatus, number>;
  /** Ошибки разбора XML с даты «присланы с»: ведомостей в них не видно. */
  parse_errors: number;
  last_parse_error_at: string | null;
  last_received_at: string | null;
}

export const rubText = (cents: number): string => (cents / 100).toFixed(2);
const rubOrNull = (cents: number | null): string | null => (cents === null ? null : rubText(cents));
const rubShow = (cents: number): string => {
  const [int, frac] = rubText(Math.abs(cents)).split('.');
  return `${cents < 0 ? '−' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${frac}`;
};

const STATE_1C_LABEL: Record<string, string> = {
  active: 'действует', deletion_mark: 'пометка удаления', unposted: 'не проведена', cancel: 'отменена',
};

const state1cOf = (receipt: IReconcileReceipt): string => {
  if (receipt.kind === 'cancel') return 'cancel';
  return receipt.inactiveReason ?? 'active';
};

/** Состояние ведомости в ФОТ: у неё — по API-состоянию (снята — без строк); надгробие без ведомости — по состоянию. */
const stateFotOf = (doc: IReconcileFotDoc | null, state: IReconcileApiState | null): 'active' | 'cancelled' | null => {
  if (doc) return doc.apiState?.state === 'cancelled' ? 'cancelled' : 'active';
  return state ? state.state : null;
};

/** Отличия присланной ведомости от ФОТ; пусто — совпадает. */
export const receiptDifferences = (
  receipt: IReconcileReceipt, doc: IReconcileFotDoc | null, state: IReconcileApiState | null,
): string[] => {
  const differences: string[] = [];
  const state1c = state1cOf(receipt);
  const stateFot = stateFotOf(doc, state);
  const active1c = state1c === 'active';
  if (stateFot === null) {
    differences.push(active1c ? 'в ФОТ нет ведомости' : `1С: ${STATE_1C_LABEL[state1c]}, в ФОТ отметки нет`);
    return differences;
  }
  // Ведомость не из API (бригады, «ЗП к выплате», файл), которую 1С прислала под своим ГУИДом («уже загружена»): у неё
  // нет версии API и свои строки — сравниваются состояние и итог, как при приёме.
  const apiOwned = !doc || doc.origin === 'api';
  const versionFot = state?.version ?? null;
  if (apiOwned && receipt.version !== null && versionFot !== receipt.version) {
    differences.push(`версия: 1С ${receipt.version}, ФОТ ${versionFot ?? '— (не из API)'}`);
  }
  if (active1c !== (stateFot === 'active')) {
    differences.push(`1С: ${STATE_1C_LABEL[state1c]}, ФОТ: ${stateFot === 'active' ? 'действует' : 'снята'}`);
  }
  if (!active1c || !doc || stateFot !== 'active') return differences;
  if (receipt.totalCents !== null && receipt.totalCents !== doc.totalCents) {
    differences.push(`итог: 1С ${rubShow(receipt.totalCents)}, ФОТ ${rubShow(doc.totalCents)}`);
  }
  if (!apiOwned) return differences;
  if (receipt.lines !== null && receipt.lines !== doc.lines1c) {
    differences.push(`строк: 1С ${receipt.lines}, ФОТ ${doc.lines1c}`);
  }
  if (receipt.linesCents !== null && receipt.linesCents !== doc.linesCents) {
    const edited = doc.keyCents === receipt.linesCents ? ' — исправлена в «Ведомостях 1С»' : '';
    differences.push(`Σ строк: 1С ${rubShow(receipt.linesCents)}, ФОТ ${rubShow(doc.linesCents)}${edited}`);
  }
  return differences;
};

/** Пояснение к совпавшей: строки, исправленные в ФОТ без смены суммы. */
const fotEditsNote = (doc: IReconcileFotDoc | null): string => {
  if (!doc) return '';
  const parts = [
    doc.editedLines > 0 ? `исправлено строк в ФОТ: ${doc.editedLines}` : '',
    doc.addedLines > 0 ? `добавлено в ФОТ: ${doc.addedLines}` : '',
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(', ')} — сумма та же` : '';
};

const sinceText = (since: string | null): string => (since ? `с ${since.split('-').reverse().join('.')}` : 'с начала журнала приёма');

const docTail = (doc: IReconcileFotDoc) => ({
  total_fot: rubText(doc.totalCents),
  lines_fot: doc.lines,
  lines_amount_fot: rubText(doc.linesCents),
  document_id: doc.id,
  revision: doc.revision,
  origin: doc.origin,
});

const rowOfReceipt = (
  receipt: IReconcileReceipt, doc: IReconcileFotDoc | null, state: IReconcileApiState | null,
): IPayoutReconcileRow => {
  const differences = receiptDifferences(receipt, doc, state);
  const accepted = ACCEPTED_RESULTS.has(receipt.result);
  let status: PayoutReconcileStatus;
  let note: string;
  // Отказ по ведомости не из API (файл, который 1С не смогла забрать) — не принята, даже если суммы те же: она не под API.
  if (differences.length === 0 && (accepted || !doc || doc.origin === 'api')) {
    status = 'ok';
    note = accepted
      ? fotEditsNote(doc)
      : `последняя присылка не принята (${receipt.message ?? receipt.result}), но в ФОТ та же версия и суммы`;
  } else if (!accepted) {
    status = 'not_accepted';
    note = [receipt.message ?? receipt.result, ...differences].join('; ');
  } else {
    status = 'differs';
    note = differences.join('; ');
  }
  const versionFot = state?.version ?? null;
  return {
    status,
    note,
    guid: receipt.guid,
    doc_number: receipt.docNumber ?? doc?.docNumber ?? '',
    doc_date: receipt.docDate ?? doc?.docDate ?? null,
    period_month: receipt.periodMonth ?? doc?.periodMonth ?? null,
    payment_method: receipt.paymentMethod ?? doc?.paymentMethod ?? null,
    organization_inn: receipt.organizationInn ?? doc?.organizationInn ?? null,
    version_1c: receipt.version === null ? null : String(receipt.version),
    version_fot: versionFot === null ? null : String(versionFot),
    state_1c: state1cOf(receipt),
    state_fot: stateFotOf(doc, state),
    total_1c: rubOrNull(receipt.totalCents),
    lines_1c: receipt.lines,
    lines_amount_1c: rubOrNull(receipt.linesCents),
    received_at: receipt.receivedAt,
    result: receipt.result,
    total_fot: null,
    lines_fot: null,
    lines_amount_fot: null,
    document_id: null,
    revision: null,
    origin: null,
    ...(doc ? docTail(doc) : {}),
    removable: false,
  };
};

/** Ведомость ФОТ без присылки с даты «присланы с». */
const rowOfFotOnly = (doc: IReconcileFotDoc, orgSent: boolean, since: string | null): IPayoutReconcileRow => {
  let status: PayoutReconcileStatus;
  let note: string;
  let removable = false;
  if (doc.origin === 'to_pay' && doc.lines === 0 && doc.supersededLines > 0) {
    status = 'replaced';
    note = `«ЗП к выплате» ЗУП2: все строки (${doc.supersededLines}) заменены ведомостями API`;
  } else if (doc.origin === 'to_pay' || doc.origin === 'brigade_sheet') {
    status = 'not_api';
    note = doc.origin === 'to_pay'
      ? `«ЗП к выплате» ЗУП2 — 1С её не передаёт${doc.supersededLines > 0 ? `; заменено API строк: ${doc.supersededLines}` : ''}`
      : 'ведомость бригады ФОТ — 1С её не передаёт';
  } else if (doc.apiState?.state === 'cancelled') {
    status = 'removed';
    note = doc.apiState.cancelSource === 'fot' ? 'снята в ФОТ — нет в 1С' : 'снята отменой из 1С';
    note = `${note}; 1С не присылала ${sinceText(since)}`;
  } else if (!orgSent) {
    status = 'not_api';
    note = `1С не присылала ведомости этой организации за месяц ${sinceText(since)}`;
  } else {
    status = 'missing_in_1c';
    note = `1С не присылала ${sinceText(since)}`;
    if (doc.origin !== 'api') {
      note = `${note}; ведомость не из API — исправить в «Ведомостях 1С»`;
    } else if (since === null) {
      note = `${note}; снять «нет в 1С» — после полной отправки месяца из 1С, указав её дату в «Присланы с»`;
    } else {
      removable = doc.guid !== null && doc.apiState?.state === 'active';
    }
  }
  return {
    status, note, guid: doc.guid, doc_number: doc.docNumber, doc_date: doc.docDate, period_month: doc.periodMonth, payment_method: doc.paymentMethod,
    organization_inn: doc.organizationInn, version_1c: null, version_fot: doc.apiState ? String(doc.apiState.version) : null,
    state_1c: null, state_fot: stateFotOf(doc, doc.apiState), total_1c: null, lines_1c: null, lines_amount_1c: null,
    received_at: null, result: null, ...docTail(doc), removable,
  };
};

const numberKey = (inn: string | null | undefined, number: string | null | undefined, date: string | null | undefined): string => (
  `${inn ?? ''}|${number ?? ''}|${date ?? ''}`
);

/**
 * Строки сверки. Пара присылки и ведомости — по ГУИДу; нет такой — по организации, номеру и дате (и прежним, до правки
 * 388) среди ведомостей не из API: бригады и «ЗП к выплате» («уже загружена»), файл, который 1С не смогла забрать.
 * Состояние API по ГУИДу — у надгробий без ведомости.
 */
export const buildPayoutReconcile = (input: {
  receipts: readonly IReconcileReceipt[];
  docs: readonly IReconcileFotDoc[];
  states: ReadonlyMap<string, IReconcileApiState>;
  /** ИНН организаций, ведомости которых 1С присылала за месяц с даты «присланы с». */
  sentInns: ReadonlySet<string>;
  since: string | null;
  month: string;
}): IPayoutReconcileRow[] => {
  const byGuid = new Map(input.docs.filter(doc => doc.guid !== null).map(doc => [doc.guid as string, doc]));
  const byNumber = new Map<string, IReconcileFotDoc>();
  for (const doc of input.docs.filter(item => item.origin !== 'api')) {
    if (doc.sourceDocNumber && doc.sourceDocDate) {
      byNumber.set(numberKey(doc.sourceOrganizationInn ?? doc.organizationInn, doc.sourceDocNumber, doc.sourceDocDate), doc);
    }
    byNumber.set(numberKey(doc.organizationInn, doc.docNumber, doc.docDate), doc);
  }
  const used = new Set<number>();
  const paired = new Map<string, IReconcileFotDoc>();
  for (const receipt of input.receipts) {
    const doc = byGuid.get(receipt.guid);
    if (doc && !used.has(doc.id)) {
      used.add(doc.id);
      paired.set(receipt.guid, doc);
    }
  }
  for (const receipt of input.receipts) {
    if (paired.has(receipt.guid) || receipt.kind === 'cancel') continue;
    const doc = byNumber.get(numberKey(receipt.organizationInn, receipt.docNumber, receipt.docDate));
    if (doc && !used.has(doc.id)) {
      used.add(doc.id);
      paired.set(receipt.guid, doc);
    }
  }
  const rows: IPayoutReconcileRow[] = [];
  for (const receipt of input.receipts) {
    const doc = paired.get(receipt.guid) ?? null;
    // Присылка про ведомость другого месяца (ведомость в ФОТ — тоже другого) — не в эту сверку.
    if (receipt.periodMonth !== null && receipt.periodMonth !== input.month && (!doc || doc.periodMonth !== input.month)) continue;
    const state = input.states.get(receipt.guid) ?? (doc?.apiState ?? null);
    rows.push(rowOfReceipt(receipt, doc, state));
  }
  for (const doc of input.docs) {
    if (used.has(doc.id) || doc.periodMonth !== input.month) continue;
    rows.push(rowOfFotOnly(doc, input.sentInns.has(doc.organizationInn), input.since));
  }
  const order = (status: PayoutReconcileStatus): number => RECONCILE_STATUS_ORDER.indexOf(status);
  return rows.sort((a, b) => order(a.status) - order(b.status)
    || (b.doc_date ?? '').localeCompare(a.doc_date ?? '')
    || a.doc_number.localeCompare(b.doc_number, 'ru', { numeric: true }));
};

const centsOfRub = (value: string | null): number => (value === null ? 0 : Math.round(Number(value) * 100));

/** Итог сверки: сколько и на какую сумму прислала 1С и сколько лежит в ФОТ. */
export const summarizePayoutReconcile = (
  rows: readonly IPayoutReconcileRow[],
  extra: { parseErrors: number; lastParseErrorAt: string | null },
): IPayoutReconcileSummary => {
  const statuses = Object.fromEntries(RECONCILE_STATUS_ORDER.map(status => [status, 0])) as Record<PayoutReconcileStatus, number>;
  let sent = 0;
  let sentCents = 0;
  let sentInactive = 0;
  let fot = 0;
  let fotCents = 0;
  let notApi = 0;
  let notApiCents = 0;
  let lastReceivedAt: string | null = null;
  for (const row of rows) {
    statuses[row.status] += 1;
    if (row.state_1c === 'active') {
      sent += 1;
      sentCents += centsOfRub(row.lines_amount_1c);
    } else if (row.state_1c !== null) {
      sentInactive += 1;
    }
    if (row.received_at && (lastReceivedAt === null || row.received_at > lastReceivedAt)) lastReceivedAt = row.received_at;
    if (row.state_fot !== 'active' || row.document_id === null || row.status === 'replaced') continue;
    if (row.status === 'not_api') {
      notApi += 1;
      notApiCents += centsOfRub(row.lines_amount_fot);
    } else {
      fot += 1;
      fotCents += centsOfRub(row.lines_amount_fot);
    }
  }
  return {
    sent, sent_amount: rubText(sentCents), sent_inactive: sentInactive,
    fot, fot_amount: rubText(fotCents), not_api: notApi, not_api_amount: rubText(notApiCents),
    statuses, parse_errors: extra.parseErrors, last_parse_error_at: extra.lastParseErrorAt, last_received_at: lastReceivedAt,
  };
};
