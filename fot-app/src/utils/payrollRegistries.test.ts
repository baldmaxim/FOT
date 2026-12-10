import { describe, expect, it } from 'vitest';

import type { IPayrollDormitoryStay } from '../services/dormitoryService';
import type {
  ICompensationStop,
  IHousingMonthRow,
  IOvertimeStop,
  IPayrollSupplementRow,
  ISalaryByDays,
} from '../services/payrollRegistryService';
import {
  buildCompensationStopExport,
  buildDormitoryRegistryExport,
  buildDormitoryRegistryRows,
  buildHousingExport,
  buildOvertimeStopExport,
  buildPlannedSupplementExport,
  buildSalaryByDaysExport,
  parseSalaryByDaysForm,
  SALARY_BY_DAYS_COLUMNS,
  salaryByDaysMonthOptions,
  salaryByDaysPeriodLabel,
  salaryByDaysRemoval,
  salaryByDaysRemovalQuestion,
  buildSupplementExport,
  supplementFileCount,
  SUPPLEMENT_FILES_EXPORT_COLUMN,
  buildSupplementRegistryRows,
  canEditSupplement,
  canEditSupplementRow,
  DORMITORY_REGISTRY_COLUMNS,
  periodIntersectsMonths,
  registryMonthOptions,
  registryMonthsParam,
  registryRemoval,
  stayCheckoutError,
  stayRemovalMode,
  stopInMonths,
  EMPLOYEE_ROW_GROUP,
  PLANNED_SUPPLEMENT_COLUMNS,
  SUPPLEMENT_COLUMNS,
  type ISupplementRegistryRow,
  supplementInMonths,
  supplementPeriod,
  supplementRowKey,
} from './payrollRegistries';
import {
  oneTimeMonthOptions,
  parseOneTimeForm,
  parsePeriodForm,
  parsePlannedForm,
} from './payrollRegistryForms';
import {
  fitRegistryColumnWidths,
  matchesNameSearch,
  registryRowGroups,
  type IRegistryColumn,
} from './tableView';

const supplement = (over: Partial<IPayrollSupplementRow>): IPayrollSupplementRow => ({
  kind: 'planned', id: null, employee_id: 1, full_name: 'Акимов С.Ю.', department: null, position: null,
  amount: '5000.00', date_from: '2026-10-01', date_to: '2026-12-31', month: null, reason: null, can_edit: true,
  ...over,
});

describe('«Доплата»', () => {
  it('период: плановая — даты, разовая — месяц', () => {
    expect(supplementPeriod(supplement({}))).toBe('01.10.2026 – 31.12.2026');
    expect(supplementPeriod(supplement({ date_to: null }))).toBe('с 01.10.2026');
    expect(supplementPeriod(supplement({ kind: 'one_time', id: 5, month: '2026-10', date_from: null, date_to: null })))
      .toBe('октябрь 2026');
  });

  it('ключ строки: плановая — по версии журнала (старый бэкенд — по сотруднику), разовая — по id', () => {
    expect(supplementRowKey(supplement({}))).toBe('planned-1');
    expect(supplementRowKey(supplement({ id: 7 }))).toBe('planned-7');
    expect(supplementRowKey(supplement({ kind: 'one_time', id: 5 }))).toBe('once-5');
  });

  const apartment = (over: Partial<IHousingMonthRow>): IHousingMonthRow => ({
    id: 5, employee_id: 3, full_name: 'Зиякулов Б.', department: null, position: null, amount: '630.00',
    check_in: '2026-10-01', check_out: '2026-11-01', address: null, can_edit: true, month: '2026-10', month_amount: '19530.00',
    ...over,
  });
  const cells = (row: ISupplementRegistryRow): string[] => SUPPLEMENT_COLUMNS.slice(3).map(column => column.text(row));

  it('общая таблица: плановая — в месяцах периода, разовая — в своём месяце', () => {
    const planned = supplement({ id: 7, date_from: '2026-10-01', date_to: '2027-01-31' });
    const once = supplement({ kind: 'one_time', id: 8, month: '2026-10', date_from: null, date_to: null, reason: 'Премия' });
    const keys = (months: string[]) => buildSupplementRegistryRows([planned, once], [], months)?.map(row => row.key);
    expect(keys(['2026-10'])).toEqual(['planned-7', 'once-8']);
    expect(keys(['2027-01'])).toEqual(['planned-7']);
    expect(keys(['2027-02'])).toEqual([]);
  });

  it('«Основание» плановой в «Доплате за месяц» — её комментарий; у разовой — основание; «Плановые доплаты» — столбец', () => {
    const planned = supplement({ id: 7, date_from: '2026-10-01', date_to: null, comment: 'Совмещение секретаря' });
    const bare = supplement({ id: 9, employee_id: 2, full_name: 'Борисов', date_from: '2026-10-01', comment: null });
    const legacy = supplement({ id: 10, employee_id: 3, full_name: 'Волков', date_from: '2026-10-01' });
    const once = supplement({
      kind: 'one_time', id: 8, month: '2026-10', date_from: null, date_to: null, reason: 'Премия', comment: null,
    });
    const rows = buildSupplementRegistryRows([planned, once, bare, legacy], [], ['2026-10']) ?? [];
    expect(rows.map(row => [row.key, row.reason, row.supplement?.comment ?? null])).toEqual([
      ['planned-7', 'Совмещение секретаря', 'Совмещение секретаря'],
      ['once-8', 'Премия', null],
      ['planned-9', null, null],
      ['planned-10', null, null],
    ]);
    expect(rows.map(row => cells(row)[3])).toEqual(['Совмещение секретаря', 'Премия', '—', '—']);
    const commentColumn = PLANNED_SUPPLEMENT_COLUMNS.find(column => column.key === 'comment');
    expect([planned, bare, legacy].map(row => commentColumn?.text(row))).toEqual(['Совмещение секретаря', '—', '—']);
  });

  it('комментарий разовой (миграция 385): отдельно от основания; у плановой и квартиры — нет; xlsx — «Комментарий»', () => {
    const planned = supplement({ id: 7, date_from: '2026-10-01', date_to: null, comment: 'Совмещение секретаря' });
    const once = (id: number, comment?: string | null) => supplement({
      kind: 'one_time', id, month: '2026-10', date_from: null, date_to: null, reason: 'Премия', comment,
    });
    const rows = buildSupplementRegistryRows(
      [planned, once(8, 'за сдачу объекта'), once(9, null), once(10)], [apartment({})], ['2026-10'],
    ) ?? [];
    expect(rows.map(row => [row.key, row.reason, row.comment])).toEqual([
      ['planned-7', 'Совмещение секретаря', null],
      ['once-8', 'Премия', 'за сдачу объекта'],
      ['once-9', 'Премия', null],
      ['once-10', 'Премия', null],
      ['apartment-5-2026-10', 'Квартира', null],
    ]);
    // Столбец «Основание» на экране (его фильтр и сортировка) — только основание.
    expect(rows.map(row => cells(row)[3])).toEqual(['Совмещение секретаря', 'Премия', 'Премия', 'Премия', 'Квартира']);
    expect(SUPPLEMENT_COLUMNS.map(column => column.key)).not.toContain('comment');
    const exported = buildSupplementExport(rows);
    const index = exported.columns.findIndex(column => column.label === 'Комментарий');
    expect(exported.rows.map(row => row.cells[index])).toEqual(['—', 'за сдачу объекта', '—', '—', '—']);
  });

  it('уволенный (миграция 396): дата увольнения у его разовой; у работающего, старого бэкенда и квартиры — null', () => {
    const once = (id: number, extra: Partial<IPayrollSupplementRow>) => supplement({
      kind: 'one_time', id, month: '2026-10', date_from: null, date_to: null, reason: 'Премия', ...extra,
    });
    const rows = buildSupplementRegistryRows([
      once(8, { employment_status: 'fired', dismissal_date: '2026-10-15' }),
      once(9, { employee_id: 2, full_name: 'Борисов', employment_status: 'active', dismissal_date: null }),
      once(10, { employee_id: 3, full_name: 'Волков' }),
    ], [apartment({})], ['2026-10']) ?? [];
    expect(rows.map(row => [row.key, row.dismissal_date])).toEqual([
      ['once-8', '2026-10-15'],
      ['once-9', null],
      ['once-10', null],
      ['apartment-5-2026-10', null],
    ]);
  });

  it('квартира в «Доплате за месяц»: «Плановая», сумма за месяц из расчёта, период — месяц, основание «Квартира»', () => {
    const rows = buildSupplementRegistryRows(
      [],
      [apartment({}), apartment({ id: 6, employee_id: 4, full_name: 'Зуев А.', check_out: null, month_amount: null })],
      ['2026-10'],
    ) ?? [];
    // Месяц не посчитан (будущий, 1-е число) — «—», а не ставка за день.
    expect(rows.map(cells)).toEqual([
      ['Плановая', '19\u00a0530,00', 'октябрь 2026', 'Квартира'],
      ['Плановая', '—', 'октябрь 2026', 'Квартира'],
    ]);
    expect(rows.map(row => [row.kind, row.housing?.id, row.supplement])).toEqual([['apartment', 5, null], ['apartment', 6, null]]);
  });

  it('квартира в нескольких месяцах — строка на месяц со своей суммой, ✎ и 🗑 — одно проживание', () => {
    const rows = buildSupplementRegistryRows(
      [],
      [apartment({ month: '2026-10', month_amount: '19530.00' }), apartment({ month: '2026-09', month_amount: '18900.00' })],
      ['2026-09', '2026-10'],
    ) ?? [];
    expect(rows.map(row => [row.key, supplementPeriod(row), row.amount, row.housing?.id])).toEqual([
      ['apartment-5-2026-09', 'сентябрь 2026', '18900.00', 5],
      ['apartment-5-2026-10', 'октябрь 2026', '19530.00', 5],
    ]);
  });

  it('один источник не загружен — строк нет: из половины данных таблица не строится', () => {
    expect(buildSupplementRegistryRows([supplement({})], undefined, ['2026-10'])).toBeUndefined();
    expect(buildSupplementRegistryRows(undefined, [apartment({})], ['2026-10'])).toBeUndefined();
  });

  it('ключи квартиры, плановой и разовой с одним id различаются', () => {
    const rows = buildSupplementRegistryRows(
      [supplement({ id: 5 }), supplement({ kind: 'one_time', id: 5, month: '2026-10', date_from: null, date_to: null })],
      [apartment({ id: 5 })],
      ['2026-10'],
    ) ?? [];
    expect(rows.map(row => row.key)).toEqual(['planned-5', 'once-5', 'apartment-5-2026-10']);
  });

  it('✎ и 🗑: у любой плановой, разовой и квартиры — по праву правки (миграции 337, 369)', () => {
    expect(canEditSupplement(supplement({}))).toBe(true);
    expect(canEditSupplement(supplement({ can_edit: false }))).toBe(false);
    expect(canEditSupplement(supplement({ kind: 'one_time', id: 5, month: '2026-10' }))).toBe(true);
    const rows = buildSupplementRegistryRows(
      [supplement({ id: 1 })],
      [apartment({}), apartment({ id: 6, can_edit: false })],
      ['2026-10'],
    ) ?? [];
    expect(rows.map(canEditSupplementRow)).toEqual([true, true, false]);
  });

  it('строки сотрудника подряд: плановые, квартира, разовые по периоду; ФИО — один раз, xlsx — в каждой строке', () => {
    const kalyazin = { employee_id: 2, full_name: 'Калязин С.А.' };
    const kvasova = { employee_id: 4, full_name: 'Квасова Т.Г.' };
    const once = (id: number, amount: string) => supplement({
      ...kvasova, kind: 'one_time', id, month: '2026-09', date_from: null, date_to: null, amount, reason: 'Допработы',
    });
    const rows = buildSupplementRegistryRows(
      [once(11, '5000.00'), supplement({ ...kalyazin, id: 7, amount: '50000.00' }), once(12, '25000.00'), once(13, '15000.00')],
      [
        apartment({ ...kalyazin, id: 9, check_in: '2026-09-01', check_out: null, month: '2026-10' }),
        apartment({ ...kalyazin, id: 9, check_in: '2026-09-01', check_out: null, month: '2026-09' }),
      ],
      ['2026-09', '2026-10'],
    ) ?? [];
    expect(rows.map(row => row.key)).toEqual([
      'planned-7', 'apartment-9-2026-09', 'apartment-9-2026-10', 'once-12', 'once-13', 'once-11',
    ]);
    expect(rows.map(row => supplementPeriod(row))).toEqual([
      '01.10.2026 – 31.12.2026', 'сентябрь 2026', 'октябрь 2026', 'сентябрь 2026', 'сентябрь 2026', 'сентябрь 2026',
    ]);
    expect(registryRowGroups(rows, EMPLOYEE_ROW_GROUP.key).map(place => (place.first ? place.index + 1 : null)))
      .toEqual([1, null, null, 2, null, null]);
    expect(buildSupplementExport(rows).rows.map(row => row.cells[1])).toEqual([
      'Калязин С.А.', 'Калязин С.А.', 'Калязин С.А.', 'Квасова Т.Г.', 'Квасова Т.Г.', 'Квасова Т.Г.',
    ]);
  });

  it('«Файлы» (миграция 354): число у разовой с файлами, иначе «—»; на экране столбца нет, в xlsx — число', () => {
    const pdf = (id: number) => ({ id, file_name: `Приказ ${id}.pdf`, file_size: 100, mime_type: 'application/pdf' });
    const once = (id: number, files?: ReturnType<typeof pdf>[]) => supplement({
      kind: 'one_time', id, month: '2026-10', date_from: null, date_to: null, reason: 'Премия', files,
    });
    const rows = buildSupplementRegistryRows(
      [once(1, [pdf(1), pdf(2)]), once(2, []), once(3), supplement({ id: 4, files: [] })], [apartment({})], ['2026-10'],
    ) ?? [];
    expect(SUPPLEMENT_COLUMNS.map(column => column.key)).not.toContain('files');
    const files = SUPPLEMENT_FILES_EXPORT_COLUMN;
    expect(rows.map(row => [row.key, files.text(row), supplementFileCount(row)])).toEqual([
      ['planned-4', '—', null],
      ['once-1', '2', 2],
      ['once-2', '—', null],
      ['once-3', '—', null],
      ['apartment-5-2026-10', '—', null],
    ]);
    const exported = buildSupplementExport(rows);
    const index = exported.columns.findIndex(column => column.label === 'Файлы');
    expect(exported.columns[index].type).toBe('int');
    expect(exported.rows.map(row => row.cells[index])).toEqual(['—', 2, '—', '—', '—']);
  });

  it('выгрузки: «Доплата за месяц», «Плановые доплаты», «Квартира»', () => {
    const at = (name: string) => expect.stringMatching(new RegExp(`^${name}_\\d{4}-\\d{2}-\\d{2}\\.xlsx$`));
    const all = buildSupplementRegistryRows([supplement({})], [apartment({})], ['2026-10']) ?? [];
    expect(buildSupplementExport(all)).toMatchObject({ title: 'Доплата за месяц', file_name: at('Доплата_за_месяц') });
    expect(buildSupplementExport(all).columns.map(column => column.label))
      .toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'Вид', 'Сумма, ₽', 'Период', 'Основание', 'Комментарий', 'Файлы', 'Удалено']);
    expect(buildPlannedSupplementExport([supplement({})])).toMatchObject({
      title: 'Плановые доплаты', file_name: at('Плановые_доплаты'),
    });
    expect(buildPlannedSupplementExport([supplement({})]).columns.map(column => column.label))
      .toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'Сумма, ₽/мес', 'Период', 'Комментарий', 'Удалено']);
    expect(buildHousingExport([apartment({})])).toMatchObject({ title: 'Квартира', file_name: at('Квартира') });
  });

  it('удалённая (миграция 402): в xlsx сумма как у действующей (money) и «Удалено дата · кто»; у действующей и квартиры — «—»', () => {
    const removed = supplement({
      kind: 'one_time', id: 7, month: '2026-10', date_from: null, date_to: null, reason: 'Премия', amount: '1500.50',
      deleted_at: '2026-12-10T09:15:00Z', deleted_by_name: 'Петрова Анна Павловна',
    });
    const rows = buildSupplementRegistryRows([removed, supplement({})], [apartment({})], ['2026-10']) ?? [];
    expect(rows.map(row => [row.key, row.deleted_at, row.deleted_by_name])).toEqual([
      ['planned-1', null, null],
      ['once-7', '2026-12-10T09:15:00Z', 'Петрова Анна Павловна'],
      ['apartment-5-2026-10', null, null],
    ]);
    const exported = buildSupplementExport(rows);
    const column = (label: string) => exported.columns.findIndex(item => item.label === label);
    expect(exported.rows.map(row => [row.cells[column('Сумма, ₽')], row.cells[column('Удалено')]])).toEqual([
      [expect.anything(), '—'],
      ['1500.50', '10.12.2026 · Петрова А. П.'],
      [expect.anything(), '—'],
    ]);
  });
});

describe('поиск по ФИО', () => {
  it('без учёта регистра и «ё»', () => {
    expect(matchesNameSearch('Карасёв Пётр', 'карасев')).toBe(true);
    expect(matchesNameSearch('Карасёв Пётр', '  ')).toBe(true);
    expect(matchesNameSearch(null, 'кар')).toBe(false);
  });
});

describe('формы', () => {
  it('проживание (🗑): идущее — окно «Дата выезда»; не начавшееся (въезд сегодня и позже) или прошедшее — удаляется', () => {
    expect(stayRemovalMode({ check_in: '2026-07-01', check_out: null }, '2026-10-20')).toBe('checkout');
    expect(stayRemovalMode({ check_in: '2026-10-05', check_out: '2026-12-01' }, '2026-10-20')).toBe('checkout');
    // Выехала 20.10 — сегодня уже не живёт.
    expect(stayRemovalMode({ check_in: '2026-07-01', check_out: '2026-10-20' }, '2026-10-20')).toBe('delete');
    expect(stayRemovalMode({ check_in: '2026-10-20', check_out: null }, '2026-10-20')).toBe('delete');
    // «Тест рабочего»: въезд 25.10, выезд 25.11 — ещё не начиналось.
    expect(stayRemovalMode({ check_in: '2026-10-25', check_out: '2026-11-25' }, '2026-10-22')).toBe('delete');
  });

  it('дата выезда: позже въезда и не позже прежнего выезда', () => {
    const stay = { check_in: '2026-09-01', check_out: '2026-11-01' };
    expect(stayCheckoutError('', stay)).toBe('Укажите дату выезда');
    expect(stayCheckoutError('2026-09-01', stay)).toBe('Дата выезда — позже въезда (01.09.2026)');
    expect(stayCheckoutError('2026-11-02', stay)).toBe('Дата выезда — не позже прежней (01.11.2026)');
    expect(stayCheckoutError('2026-09-02', stay)).toBeNull();
    expect(stayCheckoutError('2026-11-01', stay)).toBeNull();
    expect(stayCheckoutError('2030-01-01', { ...stay, check_out: null })).toBeNull();
  });

  it('плановая: окончание раньше начала; «по» пусто — бессрочно', () => {
    expect(parsePlannedForm({ selected: true, amount: '5000', dateFrom: '2026-10-01', dateTo: '2026-09-30', comment: '' }))
      .toMatchObject({ ok: false, field: 'date_to' });
    expect(parsePlannedForm({ selected: true, amount: '5000', dateFrom: '2026-10-01', dateTo: '', comment: '' }))
      .toEqual({ ok: true, payload: { amount: 5000, date_from: '2026-10-01', date_to: null, comment: null } });
  });

  it('плановая: комментарий без пробелов по краям, пусто — null, больше 500 символов — ошибка поля', () => {
    const draft = { selected: true, amount: '30000', dateFrom: '2026-10-01', dateTo: '' };
    expect(parsePlannedForm({ ...draft, comment: '  Совмещение секретаря ' }))
      .toEqual({ ok: true, payload: { amount: 30000, date_from: '2026-10-01', date_to: null, comment: 'Совмещение секретаря' } });
    expect(parsePlannedForm({ ...draft, comment: '   ' })).toMatchObject({ ok: true, payload: { comment: null } });
    expect(parsePlannedForm({ ...draft, comment: 'я'.repeat(500) })).toMatchObject({ ok: true });
    expect(parsePlannedForm({ ...draft, comment: 'я'.repeat(501) }))
      .toEqual({ ok: false, field: 'comment', message: 'Комментарий — не больше 500 символов' });
  });

  it('разовая: основание обязательно и без лишних пробелов', () => {
    expect(parseOneTimeForm({ selected: true, month: '2026-10', amount: '100', reason: '   ', comment: '' }))
      .toMatchObject({ ok: false, field: 'reason' });
    expect(parseOneTimeForm({ selected: true, month: '2026-10', amount: '100', reason: ' Премия  за объект ', comment: '' }))
      .toEqual({ ok: true, payload: { month: '2026-10', amount: 100, reason: 'Премия за объект', comment: null } });
  });

  it('разовая: комментарий (миграция 385) — пробелы по краям срезаются, пусто — null, до 500 символов', () => {
    const draft = { selected: true, month: '2026-10', amount: '100', reason: 'Премия' };
    expect(parseOneTimeForm({ ...draft, comment: '  за сдачу объекта ' }))
      .toEqual({ ok: true, payload: { month: '2026-10', amount: 100, reason: 'Премия', comment: 'за сдачу объекта' } });
    expect(parseOneTimeForm({ ...draft, comment: '   ' })).toMatchObject({ ok: true, payload: { comment: null } });
    expect(parseOneTimeForm({ ...draft, comment: 'я'.repeat(500) })).toMatchObject({ ok: true });
    expect(parseOneTimeForm({ ...draft, comment: 'я'.repeat(501) }))
      .toEqual({ ok: false, field: 'comment', message: 'Комментарий — не больше 500 символов' });
  });

  it('период «с — по»: «по» пусто — бессрочно, один день — можно; подпись «с» — в сообщении', () => {
    const period = (dateFrom: string, dateTo: string) =>
      parsePeriodForm({ selected: true, dateFrom, dateTo, fromLabel: 'Без проезда с' });
    expect(period('2026-08-01', '')).toEqual({ ok: true, payload: { date_from: '2026-08-01', date_to: null } });
    expect(period('2026-08-01', '2026-08-01')).toMatchObject({ ok: true });
    expect(period('2026-08-01', '2026-07-31')).toMatchObject({ ok: false, field: 'date_to' });
    expect(parsePeriodForm({ selected: true, dateFrom: '', dateTo: '', fromLabel: 'Доплата с' }))
      .toEqual({ ok: false, field: 'date_from', message: 'Укажите дату «Доплата с»' });
  });

  it('месяцы разовой доплаты: следующий, текущий и 11 прошлых', () => {
    const options = oneTimeMonthOptions('2026-01');
    expect(options).toHaveLength(13);
    expect(options.slice(0, 3)).toEqual(['2026-02', '2026-01', '2025-12']);
    expect(options[12]).toBe('2025-02');
  });
});

describe('ширины столбцов: подпись в одну строку, когда хватает места', () => {
  // ФИО, Отдел 140, Должность 148, Сумма 128, Действует с 160; подпись — 8px на символ.
  const column = (label: string, width?: number): IRegistryColumn<object> => ({
    key: label, label, type: 'text', width, text: () => '', sortValue: () => null,
  });
  const COLUMNS = [
    column('ФИО'), column('Отдел', 140), column('Должность', 148), column('Сумма, ₽/мес', 128), column('Действует с', 160),
  ];
  const labelWidth = (label: string): number => label.length * 8;
  const fit = (containerWidth: number) => fitRegistryColumnWidths({
    columns: COLUMNS, containerWidth, labelWidth, actionsWidth: 84,
  });

  it('места много — «Сумма, ₽/мес» расширяется (12 × 8 + 58 = 154), остальные уже влезают', () => {
    expect(fit(1700)).toEqual([undefined, 140, 148, 154, 160]);
  });

  it('места нет (как на 1280 с семью столбцами) — компактные ширины', () => {
    // 48 + 170 + 84 + 576 = 878 — запаса нет.
    expect(fit(878)).toEqual([undefined, 140, 148, 128, 160]);
    expect(fit(900)).toEqual([undefined, 140, 148, 128, 160]);
  });

  it('запаса ровно на расширение — расширяется', () => {
    expect(fit(878 + 26)).toEqual([undefined, 140, 148, 154, 160]);
  });
});

describe('ширины столбцов: запас — по тексту ячеек, а не весь у ФИО', () => {
  // Те же столбцы, сумма и дата — одной строкой; после подписей запас = контейнер − 48 − 170 − 84 − 602.
  const column = (label: string, width?: number, nowrap?: boolean): IRegistryColumn<object> => ({
    key: label, label, type: 'text', width, nowrap, text: () => '', sortValue: () => null,
  });
  const COLUMNS = [
    column('ФИО'), column('Отдел', 140), column('Должность', 148),
    column('Сумма, ₽/мес', 128, true), column('Действует с', 160, true),
  ];
  // ФИО 200 → 228, отдел 240 → 268, должность 250 → 278 (+ паддинги 28): нехватка 58 + 128 + 130 = 316.
  const fit = (containerWidth: number, contentWidths: number[] = [200, 240, 250, 999, 999]) => fitRegistryColumnWidths({
    columns: COLUMNS, containerWidth, labelWidth: label => label.length * 8, actionsWidth: 84, contentWidths,
  });

  it('места много — всем по тексту, остаток 80 пропорционально ширинам; ФИО без ширины', () => {
    // Запас 396: отдел 268 + ⌊80 × 268 / 774⌋ = 295, должность 278 + ⌊80 × 278 / 774⌋ = 306; ФИО — остаток 253.
    expect(fit(1300)).toEqual([undefined, 295, 306, 154, 160]);
  });

  it('места мало — запас пропорционально нехватке', () => {
    // Запас 296: отдел 140 + ⌊128 × 296 / 316⌋ = 259, должность 148 + ⌊130 × 296 / 316⌋ = 269; ФИО — 226.
    expect(fit(1200)).toEqual([undefined, 259, 269, 154, 160]);
  });

  it('длинный текст тянет не больше 360', () => {
    // Отдел 1000 → 360: нехватка 58 + 220 + 130 = 408; отдел 140 + ⌊220 × 296 / 408⌋ = 299, должность 148 + 94.
    expect(fit(1200, [200, 1000, 250, 0, 0])).toEqual([undefined, 299, 242, 154, 160]);
  });

  it('запаса нет — компактные ширины; переносится только ФИО — всё у него, как раньше', () => {
    expect(fit(878)).toEqual([undefined, 140, 148, 128, 160]);
    expect(fitRegistryColumnWidths({
      columns: [column('Объект'), column('Чел.', 84, true)],
      containerWidth: 1300, labelWidth: () => 0, actionsWidth: 0, contentWidths: [400, 0],
    })).toEqual([undefined, 84]);
  });
});

describe('выбор месяца в таблицах «Справочника»', () => {
  it('варианты: 24 месяца назад и 12 вперёд по возрастанию', () => {
    const options = registryMonthOptions('2026-10');
    expect(options).toHaveLength(37);
    expect(options[0]).toBe('2024-10');
    expect(options[24]).toBe('2026-10');
    expect(options.at(-1)).toBe('2027-10');
  });

  it('параметр сервера: «Весь период» — all, иначе месяцы по порядку', () => {
    expect(registryMonthsParam([])).toBe('all');
    expect(registryMonthsParam(['2026-10', '2026-09'])).toBe('2026-09,2026-10');
  });

  it('период задевает месяц: границы включительно, пусто — без границы, «Весь период» — любой', () => {
    expect(periodIntersectsMonths('2026-10-31', null, ['2026-10'])).toBe(true);
    expect(periodIntersectsMonths('2026-11-01', null, ['2026-10'])).toBe(false);
    expect(periodIntersectsMonths('2026-08-01', '2026-09-01', ['2026-09'])).toBe(true);
    expect(periodIntersectsMonths('2026-08-01', '2026-08-31', ['2026-09'])).toBe(false);
    expect(periodIntersectsMonths('2024-02-29', '2024-02-29', ['2024-02'])).toBe(true);
    expect(periodIntersectsMonths('2026-08-01', '2026-08-31', ['2026-07', '2026-08'])).toBe(true);
    expect(periodIntersectsMonths('2030-01-01', null, [])).toBe(true);
  });

  it('«Доплата»: разовая — по своему месяцу, плановая — по периоду', () => {
    const once = supplement({ kind: 'one_time', id: 5, month: '2026-11', date_from: null, date_to: null });
    expect(supplementInMonths(once, ['2026-11'])).toBe(true);
    expect(supplementInMonths(once, ['2026-10'])).toBe(false);
    expect(supplementInMonths(once, [])).toBe(true);
    expect(supplementInMonths(supplement({}), ['2026-12'])).toBe(true);
    expect(supplementInMonths(supplement({}), ['2027-01'])).toBe(false);
  });

  it('«Без проезда»: бессрочный период — во всех следующих месяцах', () => {
    const stop: ICompensationStop = {
      id: 1, employee_id: 1, full_name: 'Акимов С.Ю.', department: null, position: null,
      date_from: '2026-08-15', date_to: null, can_edit: true,
    };
    expect(stopInMonths(stop, ['2026-07'])).toBe(false);
    expect(stopInMonths(stop, ['2026-08'])).toBe(true);
    expect(stopInMonths(stop, ['2027-05'])).toBe(true);
    expect(buildCompensationStopExport([stop]).columns.map(column => column.label))
      .toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'Без проезда с', 'По']);
  });

  it('«Без переработки»: закрытый период — только в своих месяцах; «по» пусто — «бессрочно»', () => {
    const stop: IOvertimeStop = {
      id: 2, employee_id: 1, full_name: 'Акимов С.Ю.', department: null, position: null,
      date_from: '2026-09-15', date_to: '2026-10-31', can_edit: true,
    };
    expect(stopInMonths(stop, ['2026-08'])).toBe(false);
    expect(stopInMonths(stop, ['2026-09'])).toBe(true);
    expect(stopInMonths(stop, ['2026-10'])).toBe(true);
    expect(stopInMonths(stop, ['2026-11'])).toBe(false);
    const snapshot = buildOvertimeStopExport([stop, { ...stop, id: 3, date_from: '2026-11-01', date_to: null }]);
    expect(snapshot.columns.map(column => column.label))
      .toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'Без переработки с', 'По']);
    expect(snapshot.rows.map(row => row.cells.slice(-2))).toEqual([['15.09.2026', '31.10.2026'], ['01.11.2026', 'бессрочно']]);
  });

  it('«Общежитие»: только живущие, задевающие выбранные месяцы; в день выезда уже не живёт', () => {
    const stay: IPayrollDormitoryStay = {
      id: 7, employee_id: 1, full_name: 'Акимов С.Ю.', department: null, position: null, kind: 'dormitory',
      check_in: '2026-09-01', check_out: '2026-10-01', address: 'Общ. Мал.Почтовая 2\\2', amount: null, can_edit: true,
    };
    const living = { ...stay, id: 8, check_in: '2026-09-15', check_out: null, address: 'Кв. Ляпидевского 12-58' };
    const text = (months: string[]) => buildDormitoryRegistryRows([stay, living], months)
      .map(row => DORMITORY_REGISTRY_COLUMNS.slice(3).map(column => column.text(row)));

    expect(text(['2026-09'])).toEqual([
      ['Общ. Мал.Почтовая 2\\2', '01.09.2026', '01.10.2026'],
      ['Кв. Ляпидевского 12-58', '15.09.2026', '—'],
    ]);
    expect(text(['2026-10'])).toEqual([['Кв. Ляпидевского 12-58', '15.09.2026', '—']]);
    const all = buildDormitoryRegistryRows([stay, living], []);
    expect(all.map(row => [row.key, row.stay])).toEqual([['stay:7', stay], ['stay:8', living]]);
    expect(buildDormitoryRegistryExport(all).columns.map(column => column.label))
      .toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'Общежитие', 'Въезд', 'Выезд']);
  });
});

describe('🗑 в таблицах периодов: убрать с 1-го числа или удалить ошибочную', () => {
  const TODAY = '2026-10-20';

  it('идёт через 1-е число — закрыть последним днём прошлого месяца', () => {
    expect(registryRemoval({ date_from: '2026-07-01', date_to: null }, TODAY))
      .toEqual({ action: 'close', cutoff: '2026-10-01', dateTo: '2026-09-30' });
    expect(registryRemoval({ date_from: '2026-07-15', date_to: '2026-12-31' }, TODAY))
      .toEqual({ action: 'close', cutoff: '2026-10-01', dateTo: '2026-09-30' });
    expect(registryRemoval({ date_from: '2026-02-10', date_to: '2026-03-01' }, '2026-03-05'))
      .toEqual({ action: 'close', cutoff: '2026-03-01', dateTo: '2026-02-28' });
  });

  it('начинается в этом месяце или позже — удалить', () => {
    expect(registryRemoval({ date_from: '2026-10-01', date_to: null }, TODAY)).toEqual({ action: 'delete' });
    expect(registryRemoval({ date_from: '2026-12-01', date_to: '2026-12-31' }, TODAY)).toEqual({ action: 'delete' });
  });

  it('целиком в прошлом — удалить', () => {
    expect(registryRemoval({ date_from: '2026-07-01', date_to: '2026-09-30' }, TODAY)).toEqual({ action: 'delete' });
  });

  it('январь: прошлый месяц — декабрь прошлого года', () => {
    expect(registryRemoval({ date_from: '2026-11-01', date_to: null }, '2027-01-10'))
      .toEqual({ action: 'close', cutoff: '2027-01-01', dateTo: '2026-12-31' });
  });
});

describe('«Расчёты по дням»: целые месяцы', () => {
  const row = (over: Partial<ISalaryByDays> = {}): ISalaryByDays => ({
    id: 7, employee_id: 42, full_name: 'Каримов Акмал', department: 'ЛИНИЯ', position: 'Прораб',
    date_from: '2026-11-01', date_to: null, can_edit: true, ...over,
  });
  const TODAY = '2026-12-08';

  it('столбцы — месяцы словами, пустое «по» — бессрочно; xlsx = экран', () => {
    const cells = (value: ISalaryByDays) => SALARY_BY_DAYS_COLUMNS.map(column => column.text(value));
    expect(cells(row())).toEqual(['Каримов Акмал', 'ЛИНИЯ', 'Прораб', 'ноябрь 2026', 'бессрочно']);
    expect(cells(row({ date_to: '2027-02-28' })).slice(3)).toEqual(['ноябрь 2026', 'февраль 2027']);
    const snapshot = buildSalaryByDaysExport([row()]);
    expect(snapshot.file_name).toMatch(/^Расчёты_по_дням_\d{4}-\d{2}-\d{2}\.xlsx$/);
    expect(snapshot.columns.map(column => column.label)).toEqual(['№', 'ФИО', 'Отдел', 'Должность', 'По дням с', 'По']);
    expect(snapshot.rows[0].cells.slice(4)).toEqual(['ноябрь 2026', 'бессрочно']);
  });

  it('фильтр месяцев: период задевает выбранный месяц', () => {
    expect(stopInMonths(row({ date_to: '2026-11-30' }), ['2026-11'])).toBe(true);
    expect(stopInMonths(row({ date_to: '2026-11-30' }), ['2026-12'])).toBe(false);
    expect(stopInMonths(row(), ['2027-06'])).toBe(true);
    expect(stopInMonths(row({ date_from: '2027-01-01' }), ['2026-12'])).toBe(false);
  });

  it('подпись периода', () => {
    expect(salaryByDaysPeriodLabel('2026-11-01', null)).toBe('ноябрь 2026 и дальше');
    expect(salaryByDaysPeriodLabel('2026-11-01', '2026-11-30')).toBe('ноябрь 2026');
    expect(salaryByDaysPeriodLabel('2026-11', '2027-01')).toBe('ноябрь 2026 — январь 2027');
  });

  it('🗑: идёт сейчас — закрыть прошлым месяцем; не начался — удалить; в прошлом — удалить историю', () => {
    const close = salaryByDaysRemoval(row(), TODAY);
    expect(close).toEqual({ action: 'close', currentMonth: '2026-12', monthTo: '2026-11' });
    expect(salaryByDaysRemoval(row({ date_to: '2027-03-31' }), TODAY).action).toBe('close');
    expect(salaryByDaysRemoval(row({ date_from: '2026-12-01' }), TODAY)).toEqual({ action: 'delete', history: false });
    expect(salaryByDaysRemoval(row({ date_from: '2027-02-01' }), TODAY)).toEqual({ action: 'delete', history: false });
    const history = salaryByDaysRemoval(row({ date_to: '2026-11-30' }), TODAY);
    expect(history).toEqual({ action: 'delete', history: true });
    // Январь: прошлый месяц — декабрь прошлого года.
    expect(salaryByDaysRemoval(row(), '2027-01-10')).toEqual({ action: 'close', currentMonth: '2027-01', monthTo: '2026-12' });

    expect(salaryByDaysRemovalQuestion(row(), close)).toBe(
      'Каримов Акмал: декабрь 2026 и дальше — снова по часам, ноябрь 2026 — по дням (строка останется в истории). Закрыть период?',
    );
    expect(salaryByDaysRemovalQuestion(row({ date_from: '2026-12-01' }), { action: 'delete', history: false }))
      .toBe('Удалить строку: Каримов Акмал, декабрь 2026 и дальше? Эти месяцы будут по часам.');
    expect(salaryByDaysRemovalQuestion(row({ date_to: '2026-11-30' }), history)).toContain('Эти месяцы пересчитаются по часам');
  });

  it('закрыть повторно нельзя: закрытый строкой прошлого месяца — уже история, второй 🗑 — удаление с предупреждением', () => {
    const closed = row({ date_to: '2026-11-30' });
    expect(salaryByDaysRemoval(closed, TODAY)).toEqual({ action: 'delete', history: true });
  });

  it('месяцы выбора — с ноября 2026 по 12 вперёд; месяцы строки остаются', () => {
    const options = salaryByDaysMonthOptions('2026-12');
    expect(options[0]).toBe('2026-11');
    expect(options[options.length - 1]).toBe('2027-12');
    expect(options).toHaveLength(14);
    expect(salaryByDaysMonthOptions('2026-12', ['2026-09'])[0]).toBe('2026-09');
    expect(salaryByDaysMonthOptions('2026-12', ['2028-03']).at(-1)).toBe('2028-03');
  });

  it('форма: сотрудник, «с» обязателен, «по» не раньше «с», пусто — бессрочно', () => {
    expect(parseSalaryByDaysForm({ selected: false, monthFrom: '2026-11', monthTo: '' }))
      .toEqual({ ok: false, field: 'employee', message: 'Выберите сотрудника' });
    expect(parseSalaryByDaysForm({ selected: true, monthFrom: '', monthTo: '' }).ok).toBe(false);
    expect(parseSalaryByDaysForm({ selected: true, monthFrom: '2026-12', monthTo: '2026-11' }))
      .toEqual({ ok: false, field: 'month_to', message: 'Месяц «по» раньше месяца «с»' });
    expect(parseSalaryByDaysForm({ selected: true, monthFrom: '2026-11', monthTo: '' }))
      .toEqual({ ok: true, payload: { month_from: '2026-11', month_to: null } });
    expect(parseSalaryByDaysForm({ selected: true, monthFrom: '2026-11', monthTo: '2026-11' }))
      .toEqual({ ok: true, payload: { month_from: '2026-11', month_to: '2026-11' } });
  });
});
