/**
 * Реестр «Прямые выплаты ФСС» из ЗУП (корень `зп_документы_31`, имя «РеестрПрямыхВыплатФСС_…», документ «Выгрузить в УБ
 * реестр Прямые выплаты ФСС») — приём из 1С по API (POST /api/public/v1/payroll/fss, миграция 411). Решения
 * пользователя: 10.11.2026 — больничный с 4-го дня СФР платит напрямую, столбец «Выплаты ФСС (1С)»; 11.12.2026 —
 * справочник реестров, строка с галочкой «Отражать в ЗП» вычитается из «Остатка к выплате».
 *
 * Строка — один листок нетрудоспособности: ФИО, id_all и ID_FOT физлица, документ «Больничный лист» 1С, № ЭЛН, причина,
 * даты и дни оплаты СФР, суммы всего, НДФЛ и на руки — как в 1С, без пересчёта: «на руки» бывает больше «всего − НДФЛ»
 * на рубль округления (сентябрь 2026, Селиванов: НДФЛ, видимо, по частям). «Расшифровки» не читаются: в выгрузке они
 * часто пустые и с итогом строки не сходятся. Месяц — «ПериодРегистрации» реестра.
 *
 * API добавляет к выгрузке «Док_Версия» (номер изменения в очереди 1С), «Док_ПометкаУдаления», «Док_Проведен» и
 * «ФизЛицо/ID_FOT» — теги те же, что у ведомостей. Реестр с пометкой удаления или непроведённый — inactive: разбирается
 * только шапка (строки не проверяются), ФОТ его снимает.
 *
 * Fail-closed: неизвестный раздел, ИНН не СУ-10 и не СМ — ошибка. Персональные данные (паспорт, ИНН, СНИЛС,
 * гражданство, дата рождения, стаж) не извлекаются.
 */
import { createHash } from 'node:crypto';

import { parseAmountCents, PAYOUT_XML_ORGANIZATION_INNS } from './payroll-1c-payouts.parser.js';
import {
  assertKnownTags,
  child,
  fail,
  guid,
  inactiveReason,
  isoDate,
  listOf,
  parseZupXmlTree,
  plainText,
  text,
  type PayoutInactiveReason,
  type XmlNode,
} from './payroll-1c-payouts.month-xml.js';

const ROOT_NAME = 'РеестрПрямыхВыплатФСС_из_ЗУП_Предст_31_В_ЗУП_УПР';
const DOC_KIND = 'Выгрузить_в_уб_ПрямыхВыплатФСС';
const ARRAY_PATHS = new Set(['зп_документы_31.РеестрыФСС.РеестрФСС']);

const ROOT_TAGS = new Set([
  'имя', 'версия', 'имя_док', 'организация_инн', 'организация_имя', 'Док_Гуид', 'Док_Номер', 'Док_Дата',
  'ПериодРегистрации', 'Автор', 'Комментарий', 'РеестрыФСС', 'Док_Версия', 'Док_ПометкаУдаления', 'Док_Проведен',
]);
const ENTRY_TAGS = new Set([
  'Комментарий', 'ФизЛицо', 'Сотрудник', 'РеестрСведенийНеобходимыхДляНазначенияИВыплатыПособий', 'БольничныйЛист',
  'НомерЛисткаНетрудоспособности', 'Дней_ФСС', 'Сумма_Всего_ФСС', 'СтавкаНДФЛ', 'Сумма_НДФЛ_ФСС',
  'Сумма_Всего_БезНДФЛ_ФСС', 'ПричинаНетрудоспособности', 'ДатаНачалаОплаты', 'ДатаОкончанияОплаты',
  'НомерПервичногоЛисткаНетрудоспособности', 'СтажЛет', 'СтажМесяцев', 'ЭтоЭЛН', 'ПервичныйДокумент', 'Расшифровки',
]);

/** Наибольшее число строк реестра в одном запросе. */
export const FSS_MAX_LINES = 5000;
const ID_FOT_RE = /^[1-9]\d{0,9}$/;

export interface IFssLine {
  /** Номер строки в реестре с 1. */
  lineNo: number;
  fullName: string;
  /** Код физлица 1С (id_all), нижним регистром; null — нет в файле. */
  personIdAll: string | null;
  /** ID_FOT, присланный 1С (справочник GET /employees); null — нет. */
  idFot: number | null;
  /** Документ 1С «Больничный лист …» — ключ строки при новой версии реестра; null — нет. */
  sickLeaveDoc: string | null;
  sickLeaveNumber: string | null;
  reason: string | null;
  /** YYYY-MM-DD; null — нет в файле. */
  dateFrom: string | null;
  dateTo: string | null;
  days: number | null;
  grossCents: number;
  ndflCents: number;
  /** На руки — как в 1С («Сумма_Всего_БезНДФЛ_ФСС»); обычно grossCents − ndflCents. */
  amountCents: number;
}

export interface IFssRegistry {
  guid: string;
  docNumber: string;
  /** YYYY-MM-DD. */
  docDate: string;
  /** Месяц — YYYY-MM-01 («ПериодРегистрации»). */
  periodMonth: string;
  organizationInn: string;
  comment: string | null;
  /** «Док_Версия»; null — нет (без версии API принимает только проверку). */
  version: number | null;
  /** Реестр в 1С не действует: помечен на удаление или не проведён — строк нет. */
  inactive: PayoutInactiveReason | null;
  lines: IFssLine[];
  /** Канонический sha256 содержимого: тот же реестр — тот же хеш, при любой правке — другой. */
  contentHash: string;
}

/** Дата раздела, если он есть и не пустой. */
const optionalDate = (node: XmlNode, tag: string, where: string): string | null => {
  const part = node[tag];
  if (part === undefined || part === '') return null;
  return isoDate(node, tag, where);
};

const optionalDays = (node: XmlNode, where: string): number | null => {
  const raw = text(node, 'Дней_ФСС', where, false);
  if (raw === null) return null;
  if (!/^\d{1,4}$/.test(raw)) fail(`${where}: «Дней_ФСС» — не число дней`);
  return Number(raw);
};

const parseEntry = (entry: XmlNode, index: number): Omit<IFssLine, 'lineNo'> => {
  const at = `Строка ${index + 1}`;
  assertKnownTags(entry, ENTRY_TAGS, at);
  const person = child(entry, 'ФизЛицо', at);
  const fullName = text(person, 'наименование', at) as string;
  const where = `${at} (${fullName})`;
  const idAll = text(person, 'id_all', where, false);
  const idFotRaw = text(person, 'ID_FOT', where, false);
  if (idFotRaw !== null && !ID_FOT_RE.test(idFotRaw)) fail(`${where}: ID_FOT «${idFotRaw}» — не номер сотрудника ФОТ`);
  const grossCents = parseAmountCents(text(entry, 'Сумма_Всего_ФСС', where) as string, where);
  const ndflCents = parseAmountCents(text(entry, 'Сумма_НДФЛ_ФСС', where, false) ?? '0', where);
  const amountCents = parseAmountCents(text(entry, 'Сумма_Всего_БезНДФЛ_ФСС', where) as string, where);
  const dateFrom = optionalDate(entry, 'ДатаНачалаОплаты', where);
  const dateTo = optionalDate(entry, 'ДатаОкончанияОплаты', where);
  if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) fail(`${where}: начало оплаты позже окончания`);
  return {
    fullName,
    personIdAll: idAll === null ? null : guid(idAll, where),
    idFot: idFotRaw === null ? null : Number(idFotRaw),
    sickLeaveDoc: plainText(text(entry, 'БольничныйЛист', where, false), 300, `${where}, «БольничныйЛист»`),
    sickLeaveNumber: plainText(text(entry, 'НомерЛисткаНетрудоспособности', where, false), 50, `${where}, № ЭЛН`),
    reason: plainText(text(entry, 'ПричинаНетрудоспособности', where, false), 100, `${where}, причина`),
    dateFrom,
    dateTo,
    days: optionalDays(entry, where),
    grossCents,
    ndflCents,
    amountCents,
  };
};

const fssContentHash = (registry: Omit<IFssRegistry, 'contentHash'>): string => createHash('sha256').update(JSON.stringify([
  registry.guid, registry.docNumber, registry.docDate, registry.periodMonth,
  registry.lines.map(line => [
    line.lineNo, line.fullName, line.personIdAll, line.sickLeaveNumber, line.reason, line.dateFrom, line.dateTo, line.days,
    line.grossCents, line.ndflCents, line.amountCents,
  ]),
])).digest('hex');

/**
 * Разбор реестра прямых выплат ФСС. month (YYYY-MM) — ожидаемый месяц реестра (проверка); без него месяц — его
 * ПериодРегистрации. Ошибка формата — Payout1cParseError.
 */
export const parseFssRegistryXml = (xml: string, month?: string): IFssRegistry => {
  if (month !== undefined && !/^\d{4}-\d{2}$/.test(month)) fail(`Месяц «${month}» — не YYYY-MM`);
  const root = parseZupXmlTree(xml, ARRAY_PATHS);
  assertKnownTags(root, ROOT_TAGS, 'Файл');
  if (text(root, 'имя', 'Файл') !== ROOT_NAME) fail('Файл: не реестр прямых выплат ФСС («имя»)');
  if (text(root, 'имя_док', 'Файл') !== DOC_KIND) fail('Файл: не реестр прямых выплат ФСС («имя_док»)');
  const inn = text(root, 'организация_инн', 'Файл') as string;
  if (!PAYOUT_XML_ORGANIZATION_INNS.includes(inn)) fail(`Файл: реестр другой организации (ИНН ${inn})`);
  const docNumber = text(root, 'Док_Номер', 'Файл') as string;
  if (docNumber.length > 50) fail('Файл: «Док_Номер» длиннее 50 знаков');
  const where = `Реестр ${docNumber}`;
  const periodMonth = isoDate(root, 'ПериодРегистрации', where);
  if (!periodMonth.endsWith('-01')) fail(`${where}: «ПериодРегистрации» — не первое число месяца`);
  if (month !== undefined && periodMonth !== `${month}-01`) fail(`${where}: месяц реестра ${periodMonth}, ожидался ${month}`);
  const versionRaw = text(root, 'Док_Версия', where, false);
  if (versionRaw !== null && !/^[1-9]\d{0,14}$/.test(versionRaw)) fail(`${where}: «Док_Версия» — целое больше нуля`);
  const inactive = inactiveReason(root, where);
  let lines: IFssLine[] = [];
  if (inactive === null) {
    const container = child(root, 'РеестрыФСС', where);
    assertKnownTags(container, new Set(['РеестрФСС']), `${where}, «РеестрыФСС»`);
    const entries = listOf(container.РеестрФСС);
    if (entries.length > FSS_MAX_LINES) fail(`${where}: больше ${FSS_MAX_LINES} строк`);
    lines = entries.map((entry, index) => ({ lineNo: index + 1, ...parseEntry(entry, index) }));
    if (lines.length === 0) fail('В реестре нет строк');
  }
  const registry = {
    guid: guid(text(root, 'Док_Гуид', where) as string, where),
    docNumber,
    docDate: isoDate(root, 'Док_Дата', where),
    periodMonth,
    organizationInn: inn,
    comment: plainText(text(root, 'Комментарий', where, false), 1000, `${where}, «Комментарий»`),
    version: versionRaw === null ? null : Number(versionRaw),
    inactive,
    lines,
  };
  return { ...registry, contentHash: fssContentHash(registry) };
};
