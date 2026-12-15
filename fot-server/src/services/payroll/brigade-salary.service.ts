/**
 * «Табель → Зарплата» для бригады: доли «Выработки» по КТУ × учтённые часы.
 *
 * Состояния:
 *  - preliminary — месяц не закрыт: считаем по живому табелю (текущий месяц — по вчерашний день МСК),
 *    ничего не сохраняем;
 *  - fixed — все дни месяца в утверждённых закрытых подачах: результат считается по их редакциям и
 *    сохраняется в brigade_salary_results. Пересчёт — только при новой редакции или новых
 *    выработке/КТУ; правка графика задним числом сумму не меняет;
 *  - stale — месяц был зафиксирован, но подачу открыли: считаем, как preliminary, по живому табелю и текущему вводу
 *    (КТУ, выработка, «Доли») — с пометкой «Требует перерасчёта». Прежний снимок не показываем: после смены КТУ в нём
 *    осталось бы старое значение при новом в столбце КТУ («Расчёты» такой месяц тоже считают по живому табелю).
 *
 * Фиксация — при чтении, под advisory-lock на (бригада, месяц): закрытие табеля этот расчёт не
 * вызывает, поэтому ошибка зарплаты не мешает закрыть табель и отдать его в 1С.
 *
 * Выработка — по объектам (миграция 336): доля сотрудника = Σ долей на объектах. Зафиксированный результат
 * хранит и дни по объектам, и имена объектов: закрытый месяц показывается целиком из него, поздние проходы СКУД
 * дни и формулу не меняют. Результат format 1 (до 336) не показывается и пересчитывается.
 *
 * Или одной суммой на бригаду (341, mode = brigade): доля = сумма × КТУ × учтённые минуты за месяц / Σ, объекты —
 * только для показа часов (состояние by_brigade, без долей). Обе выработки сразу не бывает — следит триггер БД.
 *
 * «Доля», вписанная рублями (355): у вписанного ровно она (fixed_amount части или строки), остальным — остаток по КТУ ×
 * минуты; не сходится — share_conflicts снимка, долей на этом объекте нет. Все экраны («Зарплата по объектам»,
 * «Расчёты», «Свод», «Выплачено», ЛК) берут доли отсюда — сами из КТУ их никто не пересчитывает.
 */
import type { PoolClient } from 'pg';

import type { DbExecutor } from '../../config/postgres.js';
import { query, withReadOnlySnapshot, withTransaction } from '../../config/postgres.js';
import { listBrigadeSupervisorEmployeeIdsForDepartments } from '../../controllers/timesheet-assigned-export.controller.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { moscowTodayIso } from '../../utils/date.utils.js';
import { auditService } from '../audit.service.js';
import { loadCalendarMonth, resolveSchedulesForPeriod } from '../schedule.service.js';
import type { IDepartmentEmployeeMembership } from '../timesheet-department-assignments.service.js';
import { CURRENT_ACTIVITY_ADDRESS } from '../timesheet-export-mode.service.js';
import { UNKNOWN_OBJECT_NAME } from '../timesheet-object.service.js';
import {
  BRIGADE_UNKNOWN_OBJECT_KEY,
  buildBrigadeObjectDistribution,
  centsToMoney,
  countedMinutesForDay,
  countMemberMinutes,
  hundredthsToKtu,
  moneyToCents,
  type BrigadeDistributionState,
  type BrigadeObjectState,
  type IBrigadeDayValue,
  type IBrigadeSalaryError,
  type IBrigadeShareConflict,
  type IMemberMinutes,
  withoutIdleUnknownObject,
} from './brigade-salary.calc.js';
import {
  BRIGADE_WHOLE_SHARE_KEY,
  brigadeOutputMode,
  brigadeSalaryInputsHash,
  brigadeSalaryLockKey,
  DEFAULT_KTU_HUNDREDTHS,
  fixedSharesInCents,
  loadBrigadeSalaryInputs,
  loadBrigadeSalaryInputsMany,
  totalBrigadeOutput,
  type BrigadeOutputMode,
  type IBrigadeSalaryInputs,
} from './brigade-salary-inputs.service.js';
import {
  attachLiveObjects,
  listBrigadeMemberIds,
  loadBrigadeMonthApprovals,
  loadBrigadeMonthApprovalsMany,
  loadLiveDays,
  loadLiveObjectEntries,
  loadVersionDays,
  monthBounds,
  resolveBrigadeMonthClosure,
  type DaysByEmployee,
  type IBrigadeMonthClosure,
  type IDateRange,
} from './brigade-salary-source.service.js';

/** stale — был зафиксирован, табель снова открыт: считается по текущему табелю, как preliminary, с пометкой. */
export type BrigadeSalaryState = 'preliminary' | 'fixed' | 'stale';

/** Ключ псевдо-объекта «Текущая деятельность» — как CURRENT_ACTIVITY_KEY разбивки. */
const CURRENT_ACTIVITY_OBJECT_KEY = '__current_activity__';

/**
 * Формат сохранённого результата: 2 — по объектам (336), сумма бригаде (341) — тот же формат с mode = brigade, веса —
 * КТУ в десятых × минуты; 3 — то же, веса в сотых (миграция 414). Новые фиксации пишут 3.
 */
export const BRIGADE_RESULT_FORMAT = 3;

/**
 * Актуальные форматы: 2 читается с весами × 10 (точно, целые) и не пересчитывается — закрытые месяцы не трогаем
 * (пересчёт берёт текущие графики). Формат 1 (до 336) пересчитывается.
 */
const CURRENT_RESULT_FORMATS: readonly number[] = [2, 3];

/** Формат с весами в десятых: при чтении веса × 10. */
const TENTHS_WEIGHT_FORMAT = 2;

/** Ключ делёжа одной суммой на бригаду: все учтённые минуты месяца — один «объект»; он же ключ вписанной доли. */
const BRIGADE_WHOLE_KEY = BRIGADE_WHOLE_SHARE_KEY;

/** Конфликт вписанных долей с ключом объекта ('__brigade__' — сумма бригаде). */
export interface IBrigadeStoredShareConflict extends IBrigadeShareConflict {
  object_key: string;
}

/** Часть сотрудника на одном объекте. */
export interface IBrigadeSalaryObjectPart {
  object_key: string;
  /** Часы по дням на объекте (как в разбивке) — для показа. */
  days: Record<string, number>;
  /** Учтённые минуты на объекте — по ним доля. */
  counted_minutes: number;
  /** КТУ в сотых × учтённые минуты на объекте (у format 2 в БД — в десятых, при чтении × 10). */
  weight: number;
  /** Доля на объекте; null — нет (не внесена, делить не по чему, конфликт, ошибка). */
  amount: string | null;
  /** Доля вписана рублями (355) — эта сумма; нет поля — по формуле. */
  fixed_amount?: string;
}

export interface IBrigadeSalaryResultRow {
  employee_id: number;
  /** КТУ, по которому посчитана доля, — '1.5', '1.56'. */
  ktu: string;
  counted_minutes: number;
  /** Итог — Σ долей по объектам; null — суммы нет. */
  amount: string | null;
  source: 'version' | 'live';
  objects: IBrigadeSalaryObjectPart[];
  /** Сумма бригаде (341): доля вписана рублями (355) — эта сумма; нет поля — по формуле. */
  fixed_amount?: string;
}

/** Объект расчёта: имя и выработка заморожены вместе с ним. */
export interface IBrigadeSalaryObjectFacts {
  object_key: string;
  object_name: string;
  /** Выработка объекта, по которой посчитаны доли; null — не внесена. */
  output: string | null;
  state: BrigadeObjectState;
  /** Σ весов невписанных — точный знаменатель их долей (без вписанных — Σ весов объекта). */
  total_weight: number;
}

interface IBrigadeComputation {
  /** По какой выработке посчитано: по объектам или одной суммой на бригаду. */
  mode: BrigadeOutputMode;
  distribution: BrigadeDistributionState;
  errors: IBrigadeSalaryError[];
  rows: IBrigadeSalaryResultRow[];
  objects: IBrigadeSalaryObjectFacts[];
  /** Конфликты вписанных долей (355): на этих объектах долей нет. */
  share_conflicts: IBrigadeStoredShareConflict[];
}

interface IStoredBrigadeResult extends IBrigadeComputation {
  output_amount: string | null;
  inputs_hash: string;
  versions: Array<{ approval_id: number; version_id: number }>;
  computed_at: string;
  format: number;
}

export interface IBrigadeSalaryComputed {
  state: BrigadeSalaryState;
  /** По какой выработке посчитаны показанные доли: у fixed — по сохранённой, у открытого месяца — по текущему вводу. */
  mode: BrigadeOutputMode;
  /** Выработка, по которой посчитаны показанные доли (сумма бригаде или Σ по объектам); null — не внесена. */
  output_amount: string | null;
  distribution: BrigadeDistributionState;
  as_of: string | null;
  open_ranges: IDateRange[];
  errors: IBrigadeSalaryError[];
  computed_at: string | null;
  rows: IBrigadeSalaryResultRow[];
  objects: IBrigadeSalaryObjectFacts[];
  share_conflicts: IBrigadeStoredShareConflict[];
  inputs: IBrigadeSalaryInputs;
  member_ids: number[];
}

/** Имя объекта без снимка и разбивки: служебные ключи — по-русски, остальное — сохранённое при вводе. */
const fallbackObjectName = (key: string, inputs: IBrigadeSalaryInputs): string => {
  if (key === BRIGADE_UNKNOWN_OBJECT_KEY) return UNKNOWN_OBJECT_NAME;
  if (key === CURRENT_ACTIVITY_OBJECT_KEY) return CURRENT_ACTIVITY_ADDRESS;
  return inputs.outputs.get(key)?.object_name ?? key;
};

/** Объекты по имени; «Текущая деятельность» и «Не определён» — в конце. */
export const compareBrigadeObjects = (
  a: { object_key: string; object_name: string },
  b: { object_key: string; object_name: string },
): number => {
  const rank = (key: string): number => (key === BRIGADE_UNKNOWN_OBJECT_KEY ? 2 : key === CURRENT_ACTIVITY_OBJECT_KEY ? 1 : 0);
  return rank(a.object_key) - rank(b.object_key)
    || a.object_name.localeCompare(b.object_name, 'ru')
    || a.object_key.localeCompare(b.object_key);
};


const shiftIso = (iso: string, days: number): string => {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
};

/** По какой день считается «Предварительно»: прошлый месяц — целиком, текущий — по вчера МСК. */
export const resolvePreliminaryAsOf = (month: string, today: string = moscowTodayIso()): string | null => {
  const { start, end } = monthBounds(month);
  if (end < today) return end;
  const yesterday = shiftIso(today, -1);
  return yesterday >= start ? yesterday : null;
};

/** По полям, а не JSON.stringify: jsonb хранит ключи в своём порядке. */
const sameVersions = (
  a: ReadonlyArray<{ approval_id: number; version_id: number }>,
  b: ReadonlyArray<{ approval_id: number; version_id: number }>,
): boolean => a.length === b.length && a.every((item, index) => (
  Number(item.approval_id) === Number(b[index].approval_id) && Number(item.version_id) === Number(b[index].version_id)
));

async function supervisorIds(departmentId: string, exec?: DbExecutor): Promise<Set<number>> {
  return listBrigadeSupervisorEmployeeIdsForDepartments([departmentId], exec);
}

type MemberDays = { days: ReadonlyMap<string, IBrigadeDayValue>; source: 'version' | 'live' };

/**
 * Окладники (27.11.2026, inputs.salariedDates): даты, покрытые условиями оплаты, из делёжа убираются — их оплачивает
 * оклад по табелю (payroll-calc.service); у кого дней не осталось — того нет в строках, как начальника участка.
 */
const withoutSalaried = (
  memberIds: readonly number[],
  daysFor: (employeeId: number) => MemberDays,
  salaried: ReadonlyMap<number, readonly string[]> | undefined,
): { memberIds: number[]; daysFor: (employeeId: number) => MemberDays } => {
  if (!salaried || salaried.size === 0) return { memberIds: [...memberIds], daysFor };
  const kept = new Map<number, MemberDays>();
  for (const employeeId of memberIds) {
    const value = daysFor(employeeId);
    const covered = salaried.get(employeeId);
    if (!covered) {
      kept.set(employeeId, value);
      continue;
    }
    const skip = new Set(covered);
    const days = new Map([...value.days].filter(([date]) => !skip.has(date)));
    if (days.size > 0) kept.set(employeeId, { days, source: value.source });
  }
  return { memberIds: memberIds.filter(id => kept.has(id)), daysFor: employeeId => kept.get(employeeId)! };
};

/** Доли по дням сотрудников: общий шаг для «Предварительно» и для фиксации. */
function distribute(
  memberIds: readonly number[],
  daysFor: (employeeId: number) => MemberDays,
  schedules: Map<number, Map<string, import('../../types/index.js').IResolvedSchedule>>,
  calendar: import('../../types/index.js').IProductionCalendarMonth | null,
  inputs: IBrigadeSalaryInputs,
  extraErrors: IBrigadeSalaryError[],
  objectNames: ReadonlyMap<string, string>,
): IBrigadeComputation {
  const errors: IBrigadeSalaryError[] = [...extraErrors];
  const members = memberIds.map(employeeId => {
    const { days, source } = daysFor(employeeId);
    const counted: IMemberMinutes = countMemberMinutes(employeeId, days, schedules.get(employeeId), calendar);
    errors.push(...counted.errors);
    return {
      employee_id: employeeId,
      ktu_hundredths: inputs.ktu.get(employeeId) ?? DEFAULT_KTU_HUNDREDTHS,
      counted,
      source,
    };
  });
  // Сумма бригаде (341): вся выработка — один «объект», вес — КТУ × учтённые минуты за месяц (те же минуты, что
  // в rows[].counted_minutes, — Σ весов восстанавливается из строк). Делёж, копейки и состояния — тем же кодом.
  const mode = brigadeOutputMode(inputs);
  const outputs = mode === 'brigade'
    ? new Map([[BRIGADE_WHOLE_KEY, moneyToCents(inputs.brigadeOutput!)]])
    : new Map([...inputs.outputs].map(([key, output]) => [key, moneyToCents(output.amount)]));
  // Вписанные доли (355) — только своего режима: при сумме бригаде — ключ бригады, по объектам — ключи объектов.
  const fixedKeys = [...(inputs.fixedShares?.keys() ?? [])]
    .filter(key => (mode === 'brigade') === (key === BRIGADE_WHOLE_KEY));
  const fixed = new Map(fixedKeys.map(key => [key, fixedSharesInCents(inputs, key)]));
  const fixedAmountOf = (key: string, employeeId: number): { fixed_amount?: string } => {
    const amount = inputs.fixedShares?.get(key)?.get(employeeId);
    return amount === undefined ? {} : { fixed_amount: centsToMoney(moneyToCents(amount)) };
  };
  const result = buildBrigadeObjectDistribution(
    outputs,
    members.map(member => ({
      employee_id: member.employee_id,
      ktu_hundredths: member.ktu_hundredths,
      byObject: mode === 'brigade'
        ? new Map([[BRIGADE_WHOLE_KEY, member.counted.minutes]])
        : member.counted.byObject,
    })),
    errors,
    fixed,
  );
  const shareConflicts: IBrigadeStoredShareConflict[] = [...result.objects]
    .flatMap(([key, object]) => object.conflicts.map(conflict => ({ object_key: key, ...conflict })));

  // Объекты: с учтёнными минутами, с выработкой и с часами только для показа (минут нет — ошибка дня и т. п.).
  // У суммы бригаде — объекты с минутами или днями, только для показа: без выработки и долей.
  const keys = new Set<string>(mode === 'brigade' ? [] : result.objects.keys());
  for (const member of members) {
    for (const key of member.counted.days.keys()) keys.add(key);
    if (mode === 'brigade') for (const [key, minutes] of member.counted.byObject) if (minutes > 0) keys.add(key);
  }
  const objects: IBrigadeSalaryObjectFacts[] = [...keys].map(key => {
    if (mode === 'brigade') {
      return {
        object_key: key,
        object_name: objectNames.get(key) ?? fallbackObjectName(key, inputs),
        output: null,
        state: 'by_brigade' as const,
        total_weight: 0,
      };
    }
    const computed = result.objects.get(key);
    const output = inputs.outputs.get(key)?.amount ?? null;
    return {
      object_key: key,
      object_name: objectNames.get(key) ?? fallbackObjectName(key, inputs),
      output,
      state: computed?.state ?? (output === null ? 'no_output' : 'nothing_to_distribute'),
      total_weight: computed?.total_weight ?? 0,
    };
  }).sort(compareBrigadeObjects);

  return {
    mode,
    distribution: result.state,
    errors,
    objects,
    share_conflicts: shareConflicts,
    rows: members.map(member => {
      const total = result.totals.get(member.employee_id);
      const memberKeys = new Set([...member.counted.days.keys(), ...member.counted.byObject.keys()]);
      return {
        employee_id: member.employee_id,
        ktu: hundredthsToKtu(member.ktu_hundredths),
        counted_minutes: member.counted.minutes,
        amount: total === null || total === undefined ? null : centsToMoney(total),
        source: member.source,
        objects: objects.filter(object => memberKeys.has(object.object_key)).map(object => {
          const minutes = member.counted.byObject.get(object.object_key) ?? 0;
          const share = mode === 'brigade'
            ? undefined
            : result.objects.get(object.object_key)?.amounts?.get(member.employee_id);
          return {
            object_key: object.object_key,
            days: Object.fromEntries(member.counted.days.get(object.object_key) ?? []),
            counted_minutes: minutes,
            weight: member.ktu_hundredths * minutes,
            amount: share === undefined ? null : centsToMoney(share),
            ...(mode === 'brigade' ? {} : fixedAmountOf(object.object_key, member.employee_id)),
          };
        }),
        ...(mode === 'brigade' ? fixedAmountOf(BRIGADE_WHOLE_KEY, member.employee_id) : {}),
      };
    }),
  };
}

/** Состав бригады для предварительного расчёта, загруженный заранее (контекст бригады «Расчётов»). */
export interface IBrigadeMembers {
  /** Участники делёжа — без начальников участка. */
  memberIds: number[];
  /** Членство бригады за [1-е, asOf]: окна дней в бригаде. */
  memberships: readonly IDepartmentEmployeeMembership[];
}

async function computePreliminary(
  departmentId: string,
  month: string,
  asOf: string | null,
  inputs: IBrigadeSalaryInputs,
  members?: IBrigadeMembers,
): Promise<{ computation: IBrigadeComputation; memberIds: number[] }> {
  let memberIds = members?.memberIds;
  if (!memberIds) {
    const supervisors = await supervisorIds(departmentId);
    memberIds = (await listBrigadeMemberIds(departmentId, month)).filter(id => !supervisors.has(id));
  }
  if (asOf === null || memberIds.length === 0) {
    const empty = new Map<string, IBrigadeDayValue>();
    const kept = withoutSalaried(memberIds, () => ({ days: empty, source: 'live' }), inputs.salariedDates);
    return {
      computation: distribute(kept.memberIds, kept.daysFor, new Map(), null, inputs, [], new Map()),
      memberIds: kept.memberIds,
    };
  }
  const live = await loadLiveDays(departmentId, memberIds, month, asOf, undefined, members?.memberships);
  const empty = new Map<string, IBrigadeDayValue>();
  const kept = withoutSalaried(
    memberIds,
    employeeId => ({ days: live.days.get(employeeId) ?? empty, source: 'live' }),
    inputs.salariedDates,
  );
  const memberSet = new Set(kept.memberIds);
  return {
    computation: distribute(
      kept.memberIds,
      kept.daysFor,
      live.schedules,
      live.calendar,
      inputs,
      live.errors.filter(error => memberSet.has(error.employee_id)),
      live.objectNames,
    ),
    memberIds: kept.memberIds,
  };
}

/**
 * Расчёт по редакциям закрытого месяца. Кого нет в редакциях (уволенный в месяце увольнения),
 * считаем по живому табелю за дни в бригаде.
 */
async function computeClosed(
  client: PoolClient,
  departmentId: string,
  month: string,
  versionIds: readonly number[],
  inputs: IBrigadeSalaryInputs,
): Promise<IBrigadeComputation> {
  const { start, end } = monthBounds(month);
  const supervisors = await supervisorIds(departmentId, client);
  const members = await listBrigadeMemberIds(departmentId, month, client);
  const versionDays = await loadVersionDays(versionIds, month, client);
  const memberIds = [...new Set([...members, ...versionDays.days.keys()])]
    .filter(id => !supervisors.has(id))
    .sort((a, b) => a - b);
  const missing = memberIds.filter(id => !versionDays.days.has(id));
  const live = missing.length > 0 ? await loadLiveDays(departmentId, missing, month, end, client) : null;

  // Дни редакций без снимка объектов — веса из живой разбивки (часы дня — из редакции).
  const days: DaysByEmployee = new Map(versionDays.days);
  const errors: IBrigadeSalaryError[] = [...versionDays.errors, ...(live?.errors ?? [])];
  const objectNames = new Map([...(live?.objectNames ?? []), ...versionDays.objectNames]);
  if (versionDays.withoutObjects.size > 0) {
    const unsnapshotted: DaysByEmployee = new Map();
    for (const employeeId of memberIds) {
      const byDate = versionDays.days.get(employeeId);
      if (!byDate) continue;
      const kept = new Map([...byDate].filter(([date]) => (
        versionDays.withoutObjects.has(versionDays.versionOf.get(employeeId)?.get(date) ?? -1)
      )));
      if (kept.size > 0) unsnapshotted.set(employeeId, kept);
    }
    if (unsnapshotted.size > 0) {
      const entries = await loadLiveObjectEntries([...unsnapshotted.keys()], month, end, client);
      const attached = await attachLiveObjects(unsnapshotted, entries, month, client);
      for (const [employeeId, byDate] of attached.days) {
        days.set(employeeId, new Map([...days.get(employeeId)!, ...byDate]));
      }
      errors.push(...attached.errors);
      for (const [key, name] of attached.objectNames) if (!objectNames.has(key)) objectNames.set(key, name);
    }
  }

  const schedules = await resolveSchedulesForPeriod(memberIds.map(id => ({ id })), start, end, client);
  const [year, mon] = month.split('-').map(Number);
  const calendar = await loadCalendarMonth(year, mon, client);
  const empty = new Map<string, IBrigadeDayValue>();
  const kept = withoutSalaried(
    memberIds,
    employeeId => {
      const fromVersion = days.get(employeeId);
      if (fromVersion) return { days: fromVersion, source: 'version' };
      return { days: live?.days.get(employeeId) ?? empty, source: 'live' };
    },
    inputs.salariedDates,
  );
  const memberSet = new Set(kept.memberIds);
  return distribute(
    kept.memberIds,
    kept.daysFor,
    schedules,
    calendar,
    inputs,
    // Ошибки object_config дублируются по редакциям — по одной на сотрудника.
    dedupeErrors(errors.filter(error => memberSet.has(error.employee_id))),
    objectNames,
  );
}

const dedupeErrors = (errors: readonly IBrigadeSalaryError[]): IBrigadeSalaryError[] => {
  const seen = new Set<string>();
  return errors.filter(error => {
    const key = `${error.employee_id}|${error.code}|${error.date ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const STORED_RESULT_COLUMNS = `status, output_amount::text AS output_amount, inputs_hash, versions, errors, rows,
                      objects, format, distribution, mode, share_conflicts, computed_at::text AS computed_at`;

/**
 * Строка brigade_salary_results → сохранённый расчёт: одно правило для одной и многих бригад. У format 2 веса в десятых
 * — здесь переводятся в сотые (× 10), дальше все читают одни единицы; суммы, минуты и строки КТУ не меняются.
 */
const toStoredResult = (row: Record<string, unknown>): IStoredBrigadeResult => {
  const format = Number(row.format ?? 1);
  const scale = format === TENTHS_WEIGHT_FORMAT ? 10 : 1;
  const storedRows = (row.rows as IBrigadeSalaryResultRow[]).map(item => ({
    ...item,
    objects: (item.objects ?? []).map(part => (scale === 1 ? part : { ...part, weight: Number(part.weight) * scale })),
  }));
  const errors = row.errors as IBrigadeSalaryError[];
  const storedObjects = ((Array.isArray(row.objects) ? row.objects : []) as IBrigadeSalaryObjectFacts[])
    .map(object => (scale === 1 ? object : { ...object, total_weight: Number(object.total_weight) * scale }));
  // «Не определён» из одних неявок (расчёты до 16.11.2026) не показывается; при ошибках расчёта — как сохранено.
  const { rows, objects } = Array.isArray(errors) && errors.length > 0
    ? { rows: storedRows, objects: storedObjects }
    : withoutIdleUnknownObject(storedRows, storedObjects);
  const shareConflicts = (Array.isArray(row.share_conflicts) ? row.share_conflicts : []) as IBrigadeStoredShareConflict[];
  return {
    share_conflicts: shareConflicts,
    mode: row.mode === 'brigade' ? 'brigade' : 'objects',
    distribution: storedDistribution(row.status, row.distribution, rows),
    errors,
    rows,
    objects,
    output_amount: (row.output_amount as string | null) ?? null,
    inputs_hash: String(row.inputs_hash),
    versions: row.versions as Array<{ approval_id: number; version_id: number }>,
    computed_at: String(row.computed_at),
    format,
  };
};

/** Месяц бригады уже фиксировали (результат format 2 или 3 есть): открытый такой месяц — «Требует перерасчёта». */
async function hasStoredResult(departmentId: string, monthStart: string): Promise<boolean> {
  const found = await query<{ found: number }>(
    `SELECT 1 AS found FROM brigade_salary_results
      WHERE department_id = $1 AND month = $2::date AND format = ANY($3::smallint[]) LIMIT 1`,
    [departmentId, monthStart, [...CURRENT_RESULT_FORMATS]],
  );
  return found.length > 0;
}

async function loadStoredResult(
  departmentId: string,
  monthStart: string,
  exec?: DbExecutor,
): Promise<IStoredBrigadeResult | null> {
  const sql = `SELECT ${STORED_RESULT_COLUMNS}
                 FROM brigade_salary_results
                WHERE department_id = $1 AND month = $2::date`;
  const found = exec
    ? (await exec.query<Record<string, unknown>>(sql, [departmentId, monthStart])).rows
    : await query<Record<string, unknown>>(sql, [departmentId, monthStart]);
  const row = found[0];
  return row ? toStoredResult(row) : null;
}

/**
 * Сохранённые расчёты многих бригад месяца одним запросом; нет строки — нет ключа. Ключ — ровно переданная строка id
 * (не текст uuid из БД).
 */
async function loadStoredResultsMany(
  departmentIds: readonly string[],
  monthStart: string,
  exec: DbExecutor,
): Promise<Map<string, IStoredBrigadeResult>> {
  const found = (await exec.query<Record<string, unknown>>(
    `SELECT r.key AS request_key, ${STORED_RESULT_COLUMNS}
       FROM unnest($1::text[]) AS r(key)
       JOIN brigade_salary_results ON department_id = r.key::uuid AND month = $2::date`,
    [[...departmentIds], monthStart],
  )).rows;
  return new Map(found.map(row => [String(row.request_key), toStoredResult(row)]));
}

/**
 * Сохранённый расчёт закрытого месяца актуален: формат, отпечаток ввода и редакции подач те же. Одно условие у
 * фиксации (ensureFixed), чтения в ЛК (peekBrigadeShares) и пакетного чтения (peekBrigadeSharesMany).
 */
const isStoredCurrent = (
  stored: IStoredBrigadeResult,
  inputs: IBrigadeSalaryInputs,
  closure: IBrigadeMonthClosure,
): boolean => (
  CURRENT_RESULT_FORMATS.includes(stored.format)
  && stored.inputs_hash === brigadeSalaryInputsHash(inputs)
  && sameVersions(stored.versions, closure.versions)
);

/** Общий итог сохранённого расчёта: у format 2–3 — сохранённый; у format 1 — как было до 336. */
const storedDistribution = (
  status: unknown,
  distribution: unknown,
  rows: readonly IBrigadeSalaryResultRow[],
): BrigadeDistributionState => {
  if (distribution === 'ok' || distribution === 'no_output' || distribution === 'nothing_to_distribute'
    || distribution === 'error') return distribution;
  if (status === 'error') return 'error';
  return rows.some(row => row.amount !== null) ? 'ok' : 'no_output';
};

const totalOf = (rows: readonly IBrigadeSalaryResultRow[]): string | null => {
  const amounts = rows.filter(row => row.amount !== null);
  if (amounts.length === 0) return null;
  return centsToMoney(amounts.reduce((sum, row) => sum + moneyToCents(row.amount!), 0n));
};

/** Изменились ли суммы расчёта: пустой пересчёт (новый формат, тот же итог) в аудит не идёт. */
const amountsChanged = (
  previous: readonly IBrigadeSalaryResultRow[],
  next: readonly IBrigadeSalaryResultRow[],
): Array<{ employee_id: number; from: string | null; to: string | null }> => {
  const before = new Map(previous.map(row => [row.employee_id, row.amount]));
  const after = new Map(next.map(row => [row.employee_id, row.amount]));
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b);
  return ids
    .filter(id => (before.get(id) ?? null) !== (after.get(id) ?? null))
    .map(id => ({ employee_id: id, from: before.get(id) ?? null, to: after.get(id) ?? null }));
};

/**
 * Фиксация закрытого месяца: при первом чтении, новой редакции, новом вводе или старом формате (до 336). null — пока
 * ждали замок, месяц открыли.
 */
async function ensureFixed(
  req: AuthenticatedRequest,
  departmentId: string,
  month: string,
): Promise<{ stored: IStoredBrigadeResult; inputs: IBrigadeSalaryInputs } | null> {
  const { start } = monthBounds(month);
  return withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [brigadeSalaryLockKey(departmentId, month)]);
    const closure = resolveBrigadeMonthClosure(await loadBrigadeMonthApprovals(departmentId, month, client), month);
    if (!closure.closed) return null;
    const inputs = await loadBrigadeSalaryInputs(departmentId, start, client);
    const inputsHash = brigadeSalaryInputsHash(inputs);
    const previous = await loadStoredResult(departmentId, start, client);
    if (previous && isStoredCurrent(previous, inputs, closure)) return { stored: previous, inputs };

    const computation = await computeClosed(
      client, departmentId, month, closure.versions.map(item => item.version_id), inputs,
    );
    const output = totalBrigadeOutput(inputs);
    const saved = await client.query<{ computed_at: string }>(
      `INSERT INTO brigade_salary_results
         (department_id, month, status, output_amount, inputs_hash, versions, errors, rows, objects, format,
          distribution, mode, share_conflicts, computed_by, computed_at)
       VALUES ($1, $2::date, $3, $4::numeric, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $13,
               $14::jsonb, $12, now())
       ON CONFLICT (department_id, month) DO UPDATE SET
         status = EXCLUDED.status, output_amount = EXCLUDED.output_amount, inputs_hash = EXCLUDED.inputs_hash,
         versions = EXCLUDED.versions, errors = EXCLUDED.errors, rows = EXCLUDED.rows, objects = EXCLUDED.objects,
         format = EXCLUDED.format, distribution = EXCLUDED.distribution, mode = EXCLUDED.mode,
         share_conflicts = EXCLUDED.share_conflicts, computed_by = EXCLUDED.computed_by, computed_at = now()
       RETURNING computed_at::text AS computed_at`,
      [
        departmentId,
        start,
        computation.distribution === 'error' ? 'error' : 'fixed',
        output,
        inputsHash,
        JSON.stringify(closure.versions),
        JSON.stringify(computation.errors),
        JSON.stringify(computation.rows),
        JSON.stringify(computation.objects),
        BRIGADE_RESULT_FORMAT,
        computation.distribution,
        req.user.id,
        computation.mode,
        JSON.stringify(computation.share_conflicts),
      ],
    );

    // Пересчёт уже зафиксированного — «было → стало», только если поменялись суммы или редакции; первая фиксация
    // и перевод старого формата без изменений сумм в аудит не идут.
    if (previous) {
      const changed = amountsChanged(previous.rows, computation.rows);
      const versionsChanged = !sameVersions(previous.versions, closure.versions);
      if (changed.length > 0 || versionsChanged) {
        await auditService.logFromRequestWithClient(client, req, req.user.id, 'BRIGADE_SALARY_RECALCULATED', {
          entityType: 'brigade_salary_results',
          entityId: `${departmentId}:${month}`,
          details: {
            month,
            total: { from: totalOf(previous.rows), to: totalOf(computation.rows) },
            versions: { from: previous.versions, to: closure.versions },
            changed: changed.slice(0, 200),
          },
        });
      }
    }

    return {
      stored: {
        ...computation,
        output_amount: output,
        inputs_hash: inputsHash,
        versions: closure.versions,
        computed_at: saved.rows[0]!.computed_at,
        format: BRIGADE_RESULT_FORMAT,
      },
      inputs,
    };
  });
}

/** Доли бригады для «К выплате (ФОТ)»: только зафиксированный расчёт закрытого месяца, иначе — open. */
export interface IBrigadeShares {
  state: 'fixed' | 'open';
  /** По какой выработке посчитаны доли: по объектам или одной суммой на бригаду. */
  mode: BrigadeOutputMode;
  distribution: BrigadeDistributionState | null;
  /** Выработка, по которой посчитаны доли (сумма бригаде или Σ по объектам); null — ничего не внесено. */
  output_amount: string | null;
  rows: IBrigadeSalaryResultRow[];
  /** Объекты расчёта: имя, выработка и Σ весов — для расшифровки доли по объектам. */
  objects: IBrigadeSalaryObjectFacts[];
  /** Конфликты вписанных долей (355) — для расшифровки; нет поля — нет конфликтов. */
  share_conflicts?: IBrigadeStoredShareConflict[];
}

/** Долей нет: месяц не закрыт (или его открыли, пока ждали замок). */
const openShares = (): IBrigadeShares => (
  { state: 'open', mode: 'objects', distribution: null, output_amount: null, rows: [], objects: [] }
);

/** Доли из сохранённого расчёта закрытого месяца. */
const fixedShares = (stored: IStoredBrigadeResult): IBrigadeShares => ({
  state: 'fixed',
  mode: stored.mode,
  distribution: stored.distribution,
  output_amount: stored.output_amount,
  rows: stored.rows,
  objects: stored.objects,
  ...(stored.share_conflicts.length > 0 ? { share_conflicts: stored.share_conflicts } : {}),
});

/**
 * Зафиксированные доли бригады за месяц — тот же расчёт, что во вкладке (закрытый месяц фиксируется при первом
 * чтении). Месяц открыт или открыли, пока ждали замок, — open: доли не окончательные.
 */
export async function getBrigadeShares(
  req: AuthenticatedRequest,
  departmentId: string,
  month: string,
): Promise<IBrigadeShares> {
  const closure = resolveBrigadeMonthClosure(await loadBrigadeMonthApprovals(departmentId, month), month);
  const fixed = closure.closed ? await ensureFixed(req, departmentId, month) : null;
  return fixed ? fixedShares(fixed.stored) : openShares();
}

/**
 * Доли бригады только для чтения (расчётный лист в ЛК): зафиксированный расчёт закрытого месяца, если он актуален —
 * тот же формат, inputs_hash и редакции, что проверяет ensureFixed. Нет записи или она устарела — open: фиксирует
 * getBrigadeShares («Расчёты», вкладка табеля), здесь ни INSERT, ни UPDATE, ни аудита.
 */
export async function peekBrigadeShares(departmentId: string, month: string): Promise<IBrigadeShares> {
  const { start } = monthBounds(month);
  const closure = resolveBrigadeMonthClosure(await loadBrigadeMonthApprovals(departmentId, month), month);
  if (!closure.closed) return openShares();
  const [inputs, stored] = await Promise.all([
    loadBrigadeSalaryInputs(departmentId, start),
    loadStoredResult(departmentId, start),
  ]);
  return stored && isStoredCurrent(stored, inputs, closure) ? fixedShares(stored) : openShares();
}

/**
 * Доли бригады по пакетному чтению: fixed — актуальный сохранённый расчёт (то, что вернул бы getBrigadeShares без
 * записи); open — месяц не закрыт, с прочитанным вводом (для предварительных долей); needs_fix — месяц закрыт, а
 * расчёта нет или он не актуален: фиксирует только getBrigadeShares под замком бригады. Слово stale не берём —
 * у вкладки табеля оно значит «месяц переоткрыт».
 */
export type BrigadeSharesPeek =
  | { state: 'fixed'; shares: IBrigadeShares }
  | { state: 'open'; shares: IBrigadeShares; inputs: IBrigadeSalaryInputs }
  | { state: 'needs_fix' };

/**
 * Доли многих бригад месяца одним снимком БД (5 запросов вместо около 9 на бригаду): «Свод» и «Расчёты». Ничего не
 * пишет. Замок бригады не берётся: правку КТУ или выработки, закоммиченную после снимка, увидит следующее чтение —
 * так же читает peekBrigadeShares. Запись на каждую запрошенную бригаду (дубли схлопываются, порядок не важен).
 */
export async function peekBrigadeSharesMany(
  departmentIds: readonly string[],
  month: string,
): Promise<Map<string, BrigadeSharesPeek>> {
  const ids = [...new Set(departmentIds)].sort();
  const result = new Map<string, BrigadeSharesPeek>();
  if (ids.length === 0) return result;
  const { start } = monthBounds(month);
  const { approvals, inputs, stored } = await withReadOnlySnapshot(async client => ({
    approvals: await loadBrigadeMonthApprovalsMany(ids, month, client),
    inputs: await loadBrigadeSalaryInputsMany(ids, start, client),
    stored: await loadStoredResultsMany(ids, start, client),
  }));
  for (const departmentId of ids) {
    const closure = resolveBrigadeMonthClosure(approvals.get(departmentId) ?? [], month);
    const brigadeInputs = inputs.get(departmentId)!;
    const saved = stored.get(departmentId);
    if (!closure.closed) {
      result.set(departmentId, { state: 'open', shares: openShares(), inputs: brigadeInputs });
    } else if (saved && isStoredCurrent(saved, brigadeInputs, closure)) {
      result.set(departmentId, { state: 'fixed', shares: fixedShares(saved) });
    } else {
      result.set(departmentId, { state: 'needs_fix' });
    }
  }
  return result;
}

/**
 * Закрытый месяц без актуального сохранённого расчёта (needs_fix у peekBrigadeSharesMany) — тот же расчёт по редакциям,
 * что сделала бы фиксация (computeClosed), но в снимке только для чтения: ни записи в brigade_salary_results, ни аудита.
 * Зафиксирует его, как и раньше, первое чтение «Зарплаты по объектам», «Расчётов» или «Свода». Месяц уже открыли —
 * null: бригада считается как открытая.
 */
export async function previewClosedBrigadeShares(departmentId: string, month: string): Promise<IBrigadeShares | null> {
  const { start } = monthBounds(month);
  return withReadOnlySnapshot(async client => {
    const closure = resolveBrigadeMonthClosure(await loadBrigadeMonthApprovals(departmentId, month, client), month);
    if (!closure.closed) return null;
    const inputs = await loadBrigadeSalaryInputs(departmentId, start, client);
    const computation = await computeClosed(
      client, departmentId, month, closure.versions.map(item => item.version_id), inputs,
    );
    return {
      state: 'fixed',
      mode: computation.mode,
      distribution: computation.distribution,
      output_amount: totalBrigadeOutput(inputs),
      rows: computation.rows,
      objects: computation.objects,
      ...(computation.share_conflicts.length > 0 ? { share_conflicts: computation.share_conflicts } : {}),
    };
  });
}

/**
 * Предварительные доли открытой бригады для «Расчётов» — живой расчёт по табелю на asOf. Сохранённый результат не
 * читается и не пишется: у переоткрытого месяца прежний (stale) расчёт не берётся — незакрытый месяц считается по
 * живому табелю. Состав — из контекста бригады, членство второй раз не читается.
 */
export async function computeBrigadePreliminaryShares(
  departmentId: string,
  month: string,
  asOf: string,
  inputs: IBrigadeSalaryInputs,
  members: IBrigadeMembers,
): Promise<IBrigadeShares> {
  const { computation } = await computePreliminary(departmentId, month, asOf, inputs, members);
  return {
    state: 'open',
    mode: computation.mode,
    distribution: computation.distribution,
    output_amount: totalBrigadeOutput(inputs),
    rows: computation.rows,
    objects: computation.objects,
    ...(computation.share_conflicts.length > 0 ? { share_conflicts: computation.share_conflicts } : {}),
  };
}

/** Учтённые минуты участников бригады по дням и её выработка за месяц — счётчику «Зарплаты». */
export interface IBrigadeCountedMinutes {
  /** employee_id → дата → учтённые минуты (те же, что делят выработку; дни, покрытые окладом, убраны). */
  minutes: Map<number, Map<string, number>>;
  /** Выработка месяца (сумма бригаде или Σ по объектам); null — не внесена. */
  output: string | null;
}

/**
 * Учтённые минуты бригады по дням за [1-е, until] по живому табелю — тот же путь, что у предварительной доли
 * (computePreliminary: состав без начальников участка, окладники без своих дней, countedMinutesForDay), но без делёжа.
 * День с ошибкой (нет графика и т.п.) — без минут, как в расчёте доли. Ничего не пишет.
 */
export async function loadBrigadeCountedMinutesByDay(
  departmentId: string,
  month: string,
  until: string,
): Promise<IBrigadeCountedMinutes> {
  const { start } = monthBounds(month);
  const inputs = await loadBrigadeSalaryInputs(departmentId, start);
  const supervisors = await supervisorIds(departmentId);
  const memberIds = (await listBrigadeMemberIds(departmentId, month)).filter(id => !supervisors.has(id));
  const minutes = new Map<number, Map<string, number>>();
  const output = totalBrigadeOutput(inputs);
  if (memberIds.length === 0 || until < start) return { minutes, output };
  const live = await loadLiveDays(departmentId, memberIds, month, until);
  const empty = new Map<string, IBrigadeDayValue>();
  const kept = withoutSalaried(
    memberIds,
    employeeId => ({ days: live.days.get(employeeId) ?? empty, source: 'live' }),
    inputs.salariedDates,
  );
  for (const employeeId of kept.memberIds) {
    const byDate = new Map<string, number>();
    for (const [date, value] of kept.daysFor(employeeId).days) {
      const counted = countedMinutesForDay(value, live.schedules.get(employeeId)?.get(date), date, live.calendar);
      if ('minutes' in counted && counted.minutes > 0) byDate.set(date, counted.minutes);
    }
    if (byDate.size > 0) minutes.set(employeeId, byDate);
  }
  return { minutes, output };
}

/**
 * Расчёт бригады для вкладки: закрытый месяц — зафиксированный (целиком из сохранённого), открытый — по живому табелю и
 * текущему вводу; если месяц уже фиксировали (format 2 или 3), то с пометкой stale. Старый результат (format 1, без
 * объектов) пометки не даёт: такой открытый месяц — просто предварительный.
 */
export async function getBrigadeSalary(
  req: AuthenticatedRequest,
  departmentId: string,
  month: string,
): Promise<IBrigadeSalaryComputed> {
  const { start } = monthBounds(month);
  const closure = resolveBrigadeMonthClosure(await loadBrigadeMonthApprovals(departmentId, month), month);

  if (closure.closed) {
    const fixed = await ensureFixed(req, departmentId, month);
    if (fixed) {
      const supervisors = await supervisorIds(departmentId);
      const currentMembers = (await listBrigadeMemberIds(departmentId, month)).filter(id => !supervisors.has(id));
      return {
        state: 'fixed',
        mode: fixed.stored.mode,
        output_amount: fixed.stored.output_amount,
        distribution: fixed.stored.distribution,
        as_of: null,
        open_ranges: [],
        errors: fixed.stored.errors,
        computed_at: fixed.stored.computed_at,
        rows: fixed.stored.rows,
        objects: fixed.stored.objects,
        share_conflicts: fixed.stored.share_conflicts,
        inputs: fixed.inputs,
        member_ids: currentMembers,
      };
    }
  }

  // Открытый месяц — по живому табелю и текущему вводу. Уже фиксированный, но снова открытый — так же, с пометкой stale:
  // новый КТУ сразу во всех объектах и суммах, а не только в столбце КТУ. Снимок при этом не трогаем.
  const inputs = await loadBrigadeSalaryInputs(departmentId, start);
  const reopened = await hasStoredResult(departmentId, start);
  const asOf = resolvePreliminaryAsOf(month);
  const { computation, memberIds } = await computePreliminary(departmentId, month, asOf, inputs);
  return {
    state: reopened ? 'stale' : 'preliminary',
    mode: computation.mode,
    output_amount: totalBrigadeOutput(inputs),
    distribution: computation.distribution,
    as_of: asOf,
    open_ranges: closure.open_ranges,
    errors: computation.errors,
    computed_at: null,
    rows: computation.rows,
    objects: computation.objects,
    share_conflicts: computation.share_conflicts,
    inputs,
    member_ids: memberIds,
  };
}

/**
 * Объекты бригады за месяц, у которых можно вносить выработку: та же разбивка, что у расчёта. Закрытый месяц — из
 * зафиксированного результата (исторический ключ снимка проходит, даже если объект убрали из справочника),
 * открытый — из живого расчёта. Объект без учтённых часов и без дней сюда не попадает.
 */
export async function loadBrigadeObjectKeys(
  req: AuthenticatedRequest,
  departmentId: string,
  month: string,
): Promise<Map<string, string>> {
  const salary = await getBrigadeSalary(req, departmentId, month);
  const withHours = new Set(salary.rows.flatMap(row => row.objects
    .filter(part => part.counted_minutes > 0 || Object.keys(part.days).length > 0)
    .map(part => part.object_key)));
  return new Map(salary.objects
    .filter(object => withHours.has(object.object_key))
    .map(object => [object.object_key, object.object_name]));
}
