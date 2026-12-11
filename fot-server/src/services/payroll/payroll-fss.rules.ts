/**
 * Реестры прямых выплат ФСС (миграция 411) — чистые правила, без БД.
 *
 * Главное правило (ревью 11.12.2026): ни одна версия реестра из 1С сама не включает и не увеличивает вычет из
 * зарплаты. Галочка «Отражать в ЗП» — решение бухгалтера по конкретным данным строки; данные строки изменились —
 * решение снимается и строка ждёт новой проверки.
 *
 * Версия реестра («Док_Версия») — как у ведомостей (decidePayoutPost): меньше сохранённой — stale; та же и то же
 * содержимое — unchanged; та же и другое — 409 revision_conflict; больше — применить. Реестр из файла (356) с тем же
 * ГУИДом — под API (adopt). Тот же номер и дата под другим ГУИДом — 409 duplicate_conflict. Реестр с пометкой удаления
 * или непроведённый — снять (cancel): все галочки снимаются; новая действующая версия — restore (галочки не
 * возвращаются). Отмена неизвестного реестра — «надгробие» с версией.
 *
 * Перенос решений ФОТ на новую версию (planFssReplace): пара строк — только по ключу (физлицо + «Больничный лист» +
 * № ЭЛН + даты), единственному и в старом, и в новом реестре. Пара и существенные данные 1С (физлицо, лист, ЭЛН, даты,
 * дни, суммы, получатель) те же — галочка, месяц, правки и копии остаются. Иначе — значения 1С, галочки строки и её
 * копий сняты, предупреждение. Строки 1С больше нет (или пару не найти однозначно) — она удаляется, её копии остаются
 * для истории без галочки («осиротевшие»: отметить нельзя, вернувшаяся строка их не оживляет).
 */
import { createHash } from 'node:crypto';

import { canonicalJson } from '../../utils/canonical-json.js';
import { normalizePayoutName } from './payroll-1c-payouts.parser.js';
import type { PayoutInactiveReason } from './payroll-1c-payouts.month-xml.js';
import type { IFssLine, IFssRegistry } from './payroll-fss.parser.js';

export type FssApiAction = 'new' | 'replace' | 'restore' | 'adopted' | 'unchanged' | 'stale' | 'cancelled';

/** Реестр в ФОТ: по ГУИДу или с теми же организацией, номером и датой. */
export interface IFssStoredRegistry {
  id: number;
  guid: string;
  docNumber: string;
  docDate: string;
  periodMonth: string;
  organizationInn: string;
  origin: 'file' | 'api';
  version: number | null;
  apiHash: string | null;
  state: 'active' | 'cancelled';
  revision: number;
}

/** Хеш содержимого из 1С для сравнения версий: шапка, строки целиком, ID_FOT, признак недействия. */
export const fssApiHash = (registry: Omit<IFssRegistry, 'contentHash' | 'version'>): string => (
  createHash('sha256').update(canonicalJson({
    guid: registry.guid,
    number: registry.docNumber,
    date: registry.docDate,
    month: registry.periodMonth,
    inn: registry.organizationInn,
    comment: registry.comment,
    inactive: registry.inactive,
    lines: registry.lines.map(line => ({
      no: line.lineNo, name: line.fullName, id_all: line.personIdAll, id_fot: line.idFot, doc: line.sickLeaveDoc,
      eln: line.sickLeaveNumber, reason: line.reason, from: line.dateFrom, to: line.dateTo, days: line.days,
      gross: line.grossCents, ndfl: line.ndflCents, amount: line.amountCents,
    })),
  })).digest('hex')
);

export type FssPostDecision =
  | { kind: 'apply'; action: 'new' | 'replace' | 'restore' | 'adopt' }
  | { kind: 'cancel'; adopt: boolean }
  | { kind: 'tombstone' }
  | { kind: 'version_only' }
  | { kind: 'skip'; action: 'stale' | 'unchanged'; warning: string | null }
  | { kind: 'conflict'; code: 'revision_conflict' | 'duplicate_conflict'; message: string };

const SAME_VERSION_CANCELLED = (version: number): string => (
  `в ФОТ реестр снят этой версией (пометка удаления или не проведён) — чтобы он снова действовал, нужна «Док_Версия» больше ${version}`
);

/**
 * Что сделать с пришедшим реестром. version = null — только проверка (dry_run): считается новее сохранённой.
 * byGuid — реестр с этим ГУИДом; byNumber — с теми же организацией, номером и датой под другим ГУИДом.
 */
export const decideFssPost = (input: {
  byGuid: IFssStoredRegistry | null;
  byNumber: IFssStoredRegistry | null;
  version: number | null;
  apiHash: string;
  inactive: PayoutInactiveReason | null;
}): FssPostDecision => {
  const { byGuid, byNumber, version, apiHash, inactive } = input;
  if (byNumber && byNumber.guid !== byGuid?.guid) {
    return { kind: 'conflict', code: 'duplicate_conflict', message: 'реестр с тем же номером и датой уже есть в ФОТ под другим ГУИДом' };
  }
  if (!byGuid) return inactive ? { kind: 'tombstone' } : { kind: 'apply', action: 'new' };
  if (byGuid.origin === 'file') return inactive ? { kind: 'cancel', adopt: true } : { kind: 'apply', action: 'adopt' };

  const stored = byGuid.version ?? 0;
  if (version !== null && version < stored) return { kind: 'skip', action: 'stale', warning: null };
  if (version !== null && version === stored) {
    if (inactive) {
      return byGuid.state === 'cancelled' ? { kind: 'skip', action: 'unchanged', warning: null } : { kind: 'cancel', adopt: false };
    }
    if (byGuid.state === 'cancelled') return { kind: 'skip', action: 'stale', warning: SAME_VERSION_CANCELLED(version) };
    if (byGuid.apiHash === apiHash) return { kind: 'skip', action: 'unchanged', warning: null };
    return { kind: 'conflict', code: 'revision_conflict', message: `версия ${version} уже принята с другим содержимым` };
  }
  // Новее сохранённой.
  if (inactive) return byGuid.state === 'cancelled' ? { kind: 'version_only' } : { kind: 'cancel', adopt: false };
  if (byGuid.state === 'cancelled') return { kind: 'apply', action: 'restore' };
  if (byGuid.apiHash === apiHash) return { kind: 'version_only' };
  return { kind: 'apply', action: 'replace' };
};

/** Деньги и дни строки: значения 1С или рабочие ФОТ. */
export interface IFssValues {
  dateFrom: string | null;
  dateTo: string | null;
  days: number | null;
  grossCents: number;
  ndflCents: number;
  amountCents: number;
}

/** Строка реестра в ФОТ. source — значения 1С (у копии null), work — рабочие (правятся в ФОТ). */
export interface IFssStoredLine {
  id: number;
  lineNo: number;
  kind: '1c' | 'copy';
  rootLineId: number | null;
  fullName: string;
  personIdAll: string | null;
  idFot: number | null;
  sickLeaveDoc: string | null;
  sickLeaveNumber: string | null;
  reason: string | null;
  source: IFssValues | null;
  work: IFssValues;
  employeeId: number | null;
  employeeManual: boolean;
  reflect: boolean;
  /** YYYY-MM-01. */
  reflectMonth: string;
}

/** Сотрудник строки по данным 1С (resolvePayoutApiLines). */
export interface IFssLineTarget {
  employeeId: number | null;
  /** Причина сопоставления — в resolution_reason. */
  reason: string;
  warning: string | null;
}

/** Физлицо строки: код физлица 1С, иначе ФИО. */
const personKey = (line: { personIdAll: string | null; fullName: string }): string => (
  line.personIdAll ?? `name:${normalizePayoutName(line.fullName)}`
);

/** Ключ строки реестра между версиями: физлицо, «Больничный лист», № ЭЛН, даты оплаты (по данным 1С). */
export const fssLineKey = (line: {
  personIdAll: string | null; fullName: string; sickLeaveDoc: string | null; sickLeaveNumber: string | null;
  dateFrom: string | null; dateTo: string | null;
}): string => [personKey(line), line.sickLeaveDoc ?? '', line.sickLeaveNumber ?? '', line.dateFrom ?? '', line.dateTo ?? ''].join('|');

/** Значения 1С пришедшей строки. */
export const fssLineValues = (line: IFssLine): IFssValues => ({
  dateFrom: line.dateFrom, dateTo: line.dateTo, days: line.days,
  grossCents: line.grossCents, ndflCents: line.ndflCents, amountCents: line.amountCents,
});

const sameValues = (a: IFssValues, b: IFssValues): boolean => a.dateFrom === b.dateFrom && a.dateTo === b.dateTo
  && a.days === b.days && a.grossCents === b.grossCents && a.ndflCents === b.ndflCents && a.amountCents === b.amountCents;

/** Что изменилось в строке 1С (словами, для предупреждения). Пусто — существенные данные те же. */
const sourceChanges = (old: IFssStoredLine, line: IFssLine): string[] => {
  const changes: string[] = [];
  const source = old.source as IFssValues;
  if (personKey(old) !== personKey(line) || normalizePayoutName(old.fullName) !== normalizePayoutName(line.fullName)) changes.push('физлицо');
  if (old.sickLeaveDoc !== line.sickLeaveDoc || old.sickLeaveNumber !== line.sickLeaveNumber) changes.push('больничный лист');
  if (source.dateFrom !== line.dateFrom || source.dateTo !== line.dateTo) changes.push('даты');
  if (source.days !== line.days) changes.push('дни');
  if (source.grossCents !== line.grossCents || source.ndflCents !== line.ndflCents || source.amountCents !== line.amountCents) {
    changes.push('суммы');
  }
  return changes;
};

/** Строка 1С новой версии на месте старой (id сохраняется — копии остаются привязаны). */
export interface IFssLineUpdate {
  id: number;
  line: IFssLine;
  target: IFssLineTarget;
  employeeId: number | null;
  employeeManual: boolean;
  work: IFssValues;
  reflect: boolean;
  reflectMonth: string;
}

export interface IFssLineInsert {
  line: IFssLine;
  target: IFssLineTarget;
}

export interface IFssReplacePlan {
  updates: IFssLineUpdate[];
  inserts: IFssLineInsert[];
  /** Строки 1С, которых нет в новой версии (или пару не найти однозначно): удаляются, копии осиротеют. */
  deletes: number[];
  /** Копии, у которых снимается галочка: их строка 1С изменилась или удалена. */
  untickCopies: number[];
  /** Копии, получающие нового получателя вслед за строкой 1С. */
  copyEmployees: Array<{ id: number; employeeId: number | null }>;
  warnings: string[];
}

const describe = (line: { fullName: string; sickLeaveNumber: string | null }): string => (
  line.sickLeaveNumber ? `${line.fullName} (ЭЛН ${line.sickLeaveNumber})` : line.fullName
);

/** Ключи, встречающиеся один раз. */
const uniqueBy = <T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T> => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  const result = new Map<string, T>();
  for (const item of items) if (counts.get(keyOf(item)) === 1) result.set(keyOf(item), item);
  return result;
};

const storedKey = (line: IFssStoredLine): string => fssLineKey({
  ...line, dateFrom: line.source?.dateFrom ?? null, dateTo: line.source?.dateTo ?? null,
});

/**
 * Новая версия реестра поверх строк ФОТ. oldPeriod/newPeriod — периоды реестра (YYYY-MM-01): месяц отражения строки без
 * галочки, стоявший на старом периоде, переезжает на новый. targets — сотрудники новых строк по индексу.
 */
export const planFssReplace = (input: {
  stored: readonly IFssStoredLine[];
  lines: readonly IFssLine[];
  targets: readonly IFssLineTarget[];
  oldPeriod: string;
  newPeriod: string;
}): IFssReplacePlan => {
  const { stored, lines, targets, oldPeriod, newPeriod } = input;
  const oldLines = stored.filter(line => line.kind === '1c');
  const copiesOf = new Map<number, IFssStoredLine[]>();
  for (const copy of stored.filter(line => line.kind === 'copy' && line.rootLineId !== null)) {
    copiesOf.set(copy.rootLineId as number, [...(copiesOf.get(copy.rootLineId as number) ?? []), copy]);
  }
  const oldByKey = uniqueBy(oldLines, storedKey);
  const newByKey = uniqueBy(lines.map((line, index) => ({ line, index })), item => fssLineKey(item.line));

  const plan: IFssReplacePlan = { updates: [], inserts: [], deletes: [], untickCopies: [], copyEmployees: [], warnings: [] };
  const paired = new Set<number>();
  const hasDecisions = (old: IFssStoredLine): boolean => old.reflect
    || (copiesOf.get(old.id)?.length ?? 0) > 0
    || (old.source !== null && !sameValues(old.source, old.work));

  lines.forEach((line, index) => {
    const target = targets[index];
    const key = fssLineKey(line);
    const old = newByKey.has(key) ? oldByKey.get(key) : undefined;
    if (!old) {
      plan.inserts.push({ line, target });
      return;
    }
    paired.add(old.id);
    // Получатель: ID_FOT из 1С главнее; без него — выбранный в ФОТ вручную; иначе — сопоставление по данным 1С.
    const manual = line.idFot === null && old.employeeManual;
    const employeeId = manual ? old.employeeId : target.employeeId;
    const changes = sourceChanges(old, line);
    if (employeeId !== old.employeeId) changes.push('получатель');
    const copies = copiesOf.get(old.id) ?? [];
    if (employeeId !== old.employeeId) {
      for (const copy of copies) plan.copyEmployees.push({ id: copy.id, employeeId });
    }
    if (changes.length === 0) {
      plan.updates.push({
        id: old.id, line, target, employeeId, employeeManual: manual, work: old.work, reflect: old.reflect,
        reflectMonth: !old.reflect && old.reflectMonth === oldPeriod ? newPeriod : old.reflectMonth,
      });
      return;
    }
    plan.updates.push({
      id: old.id, line, target, employeeId, employeeManual: manual, work: fssLineValues(line), reflect: false,
      reflectMonth: old.reflect ? old.reflectMonth : newPeriod,
    });
    const tickedCopies = copies.filter(copy => copy.reflect);
    plan.untickCopies.push(...tickedCopies.map(copy => copy.id));
    if (hasDecisions(old)) {
      plan.warnings.push(`${describe(line)}: в 1С изменилось (${changes.join(', ')}) — значения из 1С, `
        + `галочки «Отражать в ЗП» строки и её копий сняты, проверьте`);
    }
  });

  for (const old of oldLines) {
    if (paired.has(old.id)) continue;
    plan.deletes.push(old.id);
    const copies = copiesOf.get(old.id) ?? [];
    plan.untickCopies.push(...copies.filter(copy => copy.reflect).map(copy => copy.id));
    if (hasDecisions(old)) {
      const ambiguous = !oldByKey.has(storedKey(old)) || lines.some(line => fssLineKey(line) === storedKey(old));
      plan.warnings.push(ambiguous
        ? `${describe(old)}: строку не удалось однозначно сопоставить с новой версией 1С — галочки сняты, копии остались для истории; отметьте заново`
        : `${describe(old)}: строки больше нет в реестре 1С — галочки сняты, копии остались для истории`);
    }
  }
  return plan;
};

/** Превышение по группе «строка 1С + копии»: отмечено больше её «к выплате» по 1С. */
export const fssGroupOverLimit = (rootSourceCents: number, tickedCents: readonly number[]): boolean => (
  tickedCents.reduce((sum, cents) => sum + cents, 0) > rootSourceCents
);

/** Даты оплаты пересекаются (нет даты — не пересекаются: сравнивать нечего). */
export const fssDatesOverlap = (
  a: { dateFrom: string | null; dateTo: string | null },
  b: { dateFrom: string | null; dateTo: string | null },
): boolean => {
  if (!a.dateFrom || !a.dateTo || !b.dateFrom || !b.dateTo) return false;
  return a.dateFrom <= b.dateTo && b.dateFrom <= a.dateTo;
};

/**
 * Тот же больничный в другом реестре (для запрета второй галочки): тот же документ «Больничный лист» 1С, либо тот же
 * № ЭЛН с пересекающимися датами оплаты (долгий больничный по частям в разных месяцах — разные выплаты, даты не
 * пересекаются).
 */
export const fssSameSickLeave = (
  a: { sickLeaveDoc: string | null; sickLeaveNumber: string | null; dateFrom: string | null; dateTo: string | null },
  b: { sickLeaveDoc: string | null; sickLeaveNumber: string | null; dateFrom: string | null; dateTo: string | null },
): boolean => {
  if (a.sickLeaveDoc !== null && a.sickLeaveDoc === b.sickLeaveDoc) return true;
  return a.sickLeaveNumber !== null && a.sickLeaveNumber === b.sickLeaveNumber && fssDatesOverlap(a, b);
};
