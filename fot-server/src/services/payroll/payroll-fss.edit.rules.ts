/**
 * Правка реестра ФСС в «Справочнике» (миграция 411) — чистые правила, без БД: что изменилось в строке, можно ли
 * поставить галочку «Отражать в ЗП».
 *
 * Галочка (решение бухгалтера отразить сумму в зарплате) — только у строки с сотрудником, не у осиротевшей копии; по
 * строке 1С вместе со всеми её копиями (любые месяцы) отмечено не больше её «к выплате» по 1С; тот же больничный не
 * отмечен в другом действующем реестре (fssSameSickLeave).
 */
import { centsToAmount } from './payroll-summary.attribution.js';
import { fssGroupOverLimit, fssSameSickLeave, type IFssStoredLine, type IFssValues } from './payroll-fss.rules.js';

/** Поля строки из окна правки и копии. Месяц отражения — YYYY-MM-01. */
export interface IFssLineFields {
  values: IFssValues;
  reflect: boolean;
  reflectMonth: string;
}

/** Что изменилось (словами, для журнала и аудита). Пусто — те же значения. */
export const fssLineChanges = (
  line: IFssStoredLine, fields: IFssLineFields, employeeId: number | null,
): string[] => {
  const changes: string[] = [];
  const { values } = fields;
  if (employeeId !== line.employeeId) changes.push('сотрудник');
  if (values.dateFrom !== line.work.dateFrom || values.dateTo !== line.work.dateTo) changes.push('даты');
  if (values.days !== line.work.days) changes.push('дни');
  if (values.grossCents !== line.work.grossCents || values.ndflCents !== line.work.ndflCents) changes.push('всего / НДФЛ');
  if (values.amountCents !== line.work.amountCents) changes.push('к выплате');
  if (fields.reflectMonth !== line.reflectMonth) changes.push('месяц отражения');
  if (fields.reflect !== line.reflect) changes.push(fields.reflect ? 'отражать в ЗП' : 'не отражать в ЗП');
  return changes;
};

/** Значения строки: даты по порядку. Деньги и дни ≥ 0 проверяет схема запроса. */
export const fssValuesError = (values: IFssValues): string | null => {
  if (values.dateFrom && values.dateTo && values.dateFrom > values.dateTo) return 'Дата «по» раньше даты «с»';
  return null;
};

/** Строка 1С группы (сама строка или строка 1С копии); у осиротевшей копии — null. */
export const fssRootOf = (line: IFssStoredLine, lines: readonly IFssStoredLine[]): IFssStoredLine | null => {
  if (line.kind === '1c') return line;
  if (line.rootLineId === null) return null;
  return lines.find(item => item.id === line.rootLineId) ?? null;
};

/** Отмеченная строка другого реестра того же сотрудника: больничный её группы и номер реестра. */
export interface IFssTickedElsewhere {
  registryNumber: string;
  registryDate: string;
  sickLeaveDoc: string | null;
  sickLeaveNumber: string | null;
  dateFrom: string | null;
  dateTo: string | null;
}

const formatDate = (date: string): string => `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`;
const rub = (cents: number): string => centsToAmount(cents).replace('.', ',');

/**
 * Можно ли, чтобы строка после правки была с галочкой. candidate — строка с новыми значениями (id нет у новой копии),
 * lines — строки реестра до правки, elsewhere — отмеченные строки сотрудника в других действующих реестрах.
 */
export const fssTickError = (input: {
  candidate: { id: number | null; employeeId: number | null; amountCents: number; root: IFssStoredLine | null };
  lines: readonly IFssStoredLine[];
  wasTicked: boolean;
  elsewhere: readonly IFssTickedElsewhere[];
}): string | null => {
  const { candidate, lines, wasTicked, elsewhere } = input;
  if (candidate.employeeId === null) return 'Сначала выберите сотрудника — без него сумму не отразить в зарплате';
  const root = candidate.root;
  if (!root || !root.source) {
    return 'Строки 1С этой копии больше нет в реестре — копия осталась для истории, отметить её нельзя';
  }
  const ticked = lines
    .filter(line => line.id !== candidate.id && line.reflect && (line.id === root.id || line.rootLineId === root.id))
    .map(line => line.work.amountCents);
  ticked.push(candidate.amountCents);
  if (fssGroupOverLimit(root.source.amountCents, ticked)) {
    const total = ticked.reduce((sum, cents) => sum + cents, 0);
    return `По строке ${root.lineNo} с копиями отмечено ${rub(total)} — больше, чем «к выплате» по 1С ${rub(root.source.amountCents)}`;
  }
  if (!wasTicked) {
    const identity = {
      sickLeaveDoc: root.sickLeaveDoc, sickLeaveNumber: root.sickLeaveNumber,
      dateFrom: root.source.dateFrom, dateTo: root.source.dateTo,
    };
    const other = elsewhere.find(item => fssSameSickLeave(identity, item));
    if (other) {
      return `Этот больничный уже отражён в зарплате в реестре № ${other.registryNumber} от ${formatDate(other.registryDate)}`;
    }
  }
  return null;
};
