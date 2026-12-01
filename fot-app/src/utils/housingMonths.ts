/**
 * «Проживание» за несколько месяцев (01.12.2026): выбор, как в «Зарплата → Расчёты». Данные — прежние запросы за
 * каждый месяц (сервер не меняется); здесь — подпись периода и сборка ответов месяцев в одну таблицу.
 */
import type { ICompensationMonthRow, IDormitoryResidentsData } from '../services/dormitoryService';
import { getMonthLabel } from './calendarUtils';
import { touchesMonth } from './housingTables';
import { formatMonthsLabel } from './monthsSelection';

/** Ответ запроса за один месяц. */
export interface IMonthResult<Data> {
  /** YYYY-MM. */
  month: string;
  data: Data;
}

/**
 * Подпись периода в заголовках таблиц и xlsx: один месяц — «Ноябрь 2026», как раньше; несколько — «Сентябрь 2026 —
 * ноябрь 2026» (подряд) или «Сентябрь 2026, ноябрь 2026».
 */
export const housingPeriodLabel = (months: ReadonlyArray<string>): string => {
  const sorted = [...months].sort();
  if (sorted.length === 1) {
    const [year, month] = sorted[0].split('-').map(Number);
    return getMonthLabel(year, month);
  }
  const label = formatMonthsLabel(sorted);
  return label.charAt(0).toUpperCase() + label.slice(1);
};

/**
 * «Общежитие» за несколько месяцев. Сервер отдаёт все записи охвата, а сведения (паспорт, крайний проход до конца
 * месяца, начальник участка) — только у задевающих месяц запроса. Каждая запись берётся из ответа самого позднего
 * выбранного месяца, который она задевает, — сведения те же, что при выборе этого месяца одного; не задевает ни
 * одного — из ответа последнего месяца. Порядок — как в ответе последнего месяца; один месяц — ответ как есть.
 */
export const mergeMonthResidents = (
  results: ReadonlyArray<IMonthResult<IDormitoryResidentsData>>,
): IDormitoryResidentsData | undefined => {
  if (results.length === 0) return undefined;
  const latestFirst = [...results].sort((a, b) => b.month.localeCompare(a.month));
  if (latestFirst.length === 1) return latestFirst[0].data;
  const ids = new Set<number>();
  const order = latestFirst.flatMap(result => result.data.residents).filter(resident => {
    if (ids.has(resident.id)) return false;
    ids.add(resident.id);
    return true;
  });
  const byMonth = latestFirst.map(result => ({
    month: result.month,
    byId: new Map(result.data.residents.map(resident => [resident.id, resident])),
  }));
  const residents = order.map(fallback => {
    for (const { month, byId } of byMonth) {
      const resident = byId.get(fallback.id);
      if (resident && touchesMonth(resident, month)) return resident;
    }
    return fallback;
  });
  return { today: latestFirst[0].data.today, residents };
};

/**
 * «Компенсация аренды» за несколько месяцев: строки всех месяцев (строка = сотрудник × месяц), по ФИО, сотруднику и
 * месяцу — сортировка таблицы по ФИО устойчива, поэтому строки сотрудника идут подряд по месяцам, тёзки не
 * перемешиваются.
 */
export const compensationMonthRows = (
  results: ReadonlyArray<IMonthResult<ICompensationMonthRow[]>>,
): ICompensationMonthRow[] => (
  results
    .flatMap(result => result.data)
    .sort((a, b) => a.full_name.localeCompare(b.full_name, 'ru')
      || a.employee_id - b.employee_id
      || a.month.localeCompare(b.month))
);

/** Ключ строки компенсации: запись с паузой есть в нескольких месяцах. */
export const compensationRowKey = (row: Pick<ICompensationMonthRow, 'id' | 'month'>): string => `${row.id}:${row.month}`;
