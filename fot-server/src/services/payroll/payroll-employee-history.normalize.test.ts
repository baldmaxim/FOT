import { describe, expect, it } from 'vitest';
import { normalizePayrollAuditRow, type IPayrollAuditRow } from './payroll-employee-history.normalize.js';

const row = (action: string, details: Record<string, unknown>, patch: Partial<IPayrollAuditRow> = {}): IPayrollAuditRow => ({
  id: 10,
  at: '2026-12-08T07:48:42.406Z',
  action,
  details,
  author: 'Бутенко Наталья Валентиновна',
  ...patch,
});

const fields = (change: ReturnType<typeof normalizePayrollAuditRow>) =>
  change?.fields.map(field => [field.label, field.before, field.after]);

describe('normalizePayrollAuditRow', () => {
  it('разовая доплата: правка — только изменённые поля, месяц в заголовке', () => {
    const change = normalizePayrollAuditRow(row('PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED', {
      from: { employee_id: 1, month: '2026-12', amount: '100000.00', reason: 'Премия', comment: 'премия пеновация' },
      to: { employee_id: 1, month: '2026-12', amount: '100000.00', reason: 'Премия', comment: 'премия реновация' },
    }));
    expect(change).toMatchObject({ id: 'audit:10', section: 'one_time', op: 'updated', month: '2026-12' });
    expect(fields(change)).toEqual([['Комментарий', 'премия пеновация', 'премия реновация']]);
  });

  it('смена месяца — поле «Месяц» было → стало', () => {
    const change = normalizePayrollAuditRow(row('PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED', {
      from: { month: '2026-12', amount: '1.00' }, to: { month: '2026-11', amount: '1.00' },
    }));
    expect(change?.month).toBe('2026-11');
    expect(fields(change)).toEqual([['Месяц', '2026-12', '2026-11']]);
  });

  it('удаление — снимок «было» без месяца (он в заголовке)', () => {
    const change = normalizePayrollAuditRow(row('PAYROLL_ONE_TIME_SUPPLEMENT_DELETED', {
      employee_id: 493, month: '2026-11', amount: '262000.00', reason: 'Премия', comment: 'ЗОС', files: [{ file_name: 'a.png' }],
    }));
    expect(change).toMatchObject({ op: 'deleted', month: '2026-11' });
    expect(fields(change)).toEqual([['Сумма', '262000.00', null], ['Основание', 'Премия', null], ['Комментарий', 'ЗОС', null]]);
  });

  it('удержание питания: before/after распределения; вид — в заголовке', () => {
    const change = normalizePayrollAuditRow(row('STAFF_DEDUCTION_UPDATED', {
      before: { month: '2026-11', amount: '9001.00', kind_name: 'Питание', employee_id: 21, worked_days: 28, distribution_revision: 1 },
      after: { month: '2026-11', amount: '9036.00', kind_name: 'Питание', employee_id: 21, worked_days: 28, distribution_revision: 2 },
    }));
    expect(change).toMatchObject({ section: 'deduction', context: 'Питание', month: '2026-11' });
    expect(fields(change)).toEqual([['Сумма', '9001.00', '9036.00']]);
  });

  it('добавленное удержание — без «Вид» в полях', () => {
    const change = normalizePayrollAuditRow(row('STAFF_DEDUCTION_ADDED', {
      employee_id: 207, month: '2026-12', amount: '1979.81', kind_name: 'Спецодежда', comment: 'Обходной',
    }));
    expect(change?.context).toBe('Спецодежда');
    expect(fields(change)).toEqual([['Сумма', null, '1979.81'], ['Комментарий', null, 'Обходной']]);
  });

  it('правка без видимых полей пропускается, с файлами — нет', () => {
    const same = { month: '2026-11', amount: '1.00' };
    expect(normalizePayrollAuditRow(row('STAFF_DEDUCTION_UPDATED', { from: same, to: same }))).toBeNull();
    expect(normalizePayrollAuditRow(row('STAFF_DEDUCTION_UPDATED', { from: same, to: same, files_added: [{}] })))
      .toMatchObject({ files_added: 1, files_removed: 0, fields: [] });
  });

  it('проживание: импорт с полями { from, to } и автоматика без автора', () => {
    const change = normalizePayrollAuditRow(row('DORMITORY_STAY_UPDATED', {
      source: 'import', address: 'Общ. Свободы 35', check_in: '2026-09-01', check_out: { from: null, to: '2026-11-19' }, employee_id: 2189,
    }, { author: null }));
    expect(change).toMatchObject({ section: 'housing', context: 'Общ. Свободы 35', author: null });
    expect(fields(change)).toEqual([['Выезд', null, '2026-11-19']]);
  });

  it('удалённое проживание — галочки «нет» не показываются', () => {
    const change = normalizePayrollAuditRow(row('DORMITORY_STAY_DELETED', {
      kind: 'dormitory', address: 'Общ. Нагатинская 34', check_in: '2026-11-19', paid: false, suspended: false, employee_id: 1,
    }));
    expect(fields(change)).toEqual([['Где живёт', 'dormitory', null], ['Заезд', '2026-11-19', null]]);
  });

  it('КТУ — было → стало, бригада в заголовке', () => {
    const change = normalizePayrollAuditRow(row('BRIGADE_SALARY_KTU_SET', {
      ktu: { from: '1.0', to: '0.8' }, month: '2026-10', department: 'бр.Зиякулов К.Э.', employee_id: 6556,
    }));
    expect(change).toMatchObject({ section: 'ktu', context: 'бр.Зиякулов К.Э.', month: '2026-10' });
    expect(fields(change)).toEqual([['КТУ', '1.0', '0.8']]);
  });

  it('«Доплачено» — сумма и месяцы', () => {
    expect(normalizePayrollAuditRow(row('PAYROLL_TERMS_RECALC_SETTLED', {
      employee_id: 1, total: '5000.00', months: ['2026-10-01', '2026-11-01'],
    }))).toMatchObject({ section: 'recalc', op: 'settled', months: ['2026-10', '2026-11'], fields: [{ after: '5000.00' }] });
  });

  describe('исправление условий', () => {
    const assigned = {
      employee_id: 573, effective_from: '2026-10-20', calc_type: 'salary', monthly_salary: 113100, bonus_amount: 56900,
      travel_compensation: null, previous_terms_id: 29,
    };

    it('впредь — replaced_terms: было — строка той же даты, позже — списком', () => {
      const change = normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', {
        ...assigned,
        replaced_terms: [
          { effective_from: '2026-10-20', calc_type: 'salary', monthly_salary: '170000.00', hourly_rate: null, bonus_amount: '56900.00', travel_compensation: '3000.00' },
          { effective_from: '2026-12-01', calc_type: 'salary', monthly_salary: '180000.00', hourly_rate: null, bonus_amount: null, travel_compensation: null },
        ],
      }));
      expect(change).toMatchObject({ section: 'terms', op: 'corrected', date: '2026-10-20', previous_from: null, later_dates: ['2026-12-01'] });
      // Премия та же (56900.00 = 56900) — строки нет.
      expect(fields(change)).toEqual([
        ['Оклад / ставка', '170000.00', '113100'],
        ['Проезд', '3000.00', null],
      ]);
    });

    it('новые условия без удалённых строк — не исправление', () => {
      expect(normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', { ...assigned, replaced_terms: [] }))).toBeNull();
      expect(normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', assigned, { replaced_by_audit: null }))).toBeNull();
    });

    it('прошлое — из пересчёта (348): удалённые строки с даты правки', () => {
      const change = normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', { ...assigned, effective_from: '2026-08-01', monthly_salary: 160000, bonus_amount: null }, {
        recalc_previous: [
          { effective_from: '2026-07-01', calc_type: 'salary', monthly_salary: '95000.00', bonus_amount: null },
          { effective_from: '2026-08-01', calc_type: 'salary', monthly_salary: '150000.00', bonus_amount: null },
        ],
      }));
      expect(fields(change)).toEqual([['Оклад / ставка', '150000.00', '160000']]);
      expect(change?.later_dates).toEqual([]);
    });

    it('прошлое без пересчёта — прежняя запись аудита удалённой строки', () => {
      const change = normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', assigned, {
        recalc_previous: null,
        replaced_by_audit: [{ effective_from: '2026-10-20', calc_type: 'salary', monthly_salary: 113100, bonus_amount: null }],
      }));
      expect(fields(change)).toEqual([['Премия', null, '56900']]);
    });

    it('перенос даты без смены суммы — исправление с прежней датой', () => {
      const moved = { ...assigned, effective_from: '2026-09-01', monthly_salary: 350000, bonus_amount: null };
      const change = normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', moved, {
        recalc_previous: null,
        replaced_by_audit: [{ effective_from: '2026-10-01', calc_type: 'salary', monthly_salary: 350000, bonus_amount: null }],
      }));
      expect(change).toMatchObject({ section: 'terms', date: '2026-09-01', previous_from: '2026-10-01', later_dates: [] });
      expect(fields(change)).toEqual([]);
    });

    it('пересохранение тех же условий на ту же дату — не исправление', () => {
      const same = { ...assigned, effective_from: '2026-12-01', monthly_salary: 225000, bonus_amount: null };
      expect(normalizePayrollAuditRow(row('PAYROLL_TERMS_ASSIGNED', same, {
        recalc_previous: null,
        replaced_by_audit: [{ effective_from: '2026-12-01', calc_type: 'salary', monthly_salary: 225000, bonus_amount: null }],
      }))).toBeNull();
    });
  });

  it('незнакомое действие — null', () => {
    expect(normalizePayrollAuditRow(row('PAYROLL_PLANNED_SUPPLEMENT_SET', {}))).toBeNull();
  });
});
