import { describe, expect, it } from 'vitest';

import type { ILeaveRequest } from '../services/leaveRequestService';
import type { IWeekendMissingDay } from '../types/timesheet';
import {
  buildWeekendApprovalHints,
  WEEKEND_NO_HOURS_HINT,
  WEEKEND_NOT_APPROVED_HINT,
} from './employeeWeekendApproval';

const EMPLOYEE_ID = 42;

const day = (date: string, extra: Partial<IWeekendMissingDay> = {}): IWeekendMissingDay => (
  { employee_id: EMPLOYEE_ID, date, without_hours: false, ...extra }
);

const request = (extra: Partial<ILeaveRequest>): ILeaveRequest => ({
  id: 1,
  employee_id: EMPLOYEE_ID,
  request_type: 'work',
  status: 'pending',
  start_date: '2026-11-14',
  end_date: '2026-11-14',
  reason: null,
  reviewer_id: null,
  reviewed_at: null,
  review_comment: null,
  correction_date: null,
  correction_status: null,
  correction_hours: null,
  selected_dates: null,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
  ...extra,
} as ILeaveRequest);

const run = (
  weekendMissing: IWeekendMissingDay[],
  requests: ILeaveRequest[] = [],
  monthKey = '2026-11',
  todayIso = '2026-12-04',
) => buildWeekendApprovalHints({ weekendMissing, employeeId: EMPLOYEE_ID, monthKey, todayIso, requests });

describe('buildWeekendApprovalHints', () => {
  it('выход с часами — подсказка «Работа в выходной», без часов — «Корректировка табеля»', () => {
    const hints = run([day('2026-11-14'), day('2026-11-15', { without_hours: true })]);
    expect([...hints]).toEqual([
      ['2026-11-14', WEEKEND_NOT_APPROVED_HINT],
      ['2026-11-15', WEEKEND_NO_HOURS_HINT],
    ]);
  });

  it('только свои дни этого месяца', () => {
    const hints = run([day('2026-11-14', { employee_id: 7 }), day('2026-12-05'), day('2026-11-21')]);
    expect([...hints.keys()]).toEqual(['2026-11-21']);
  });

  it('до ноября 2026 рамок нет', () => {
    expect(run([day('2026-10-31')], [], '2026-10').size).toBe(0);
  });

  it('сегодня и будущее — без рамки', () => {
    const hints = run([day('2026-12-03'), day('2026-12-04'), day('2026-12-05')], [], '2026-12', '2026-12-04');
    expect([...hints.keys()]).toEqual(['2026-12-03']);
  });

  it('поданное заявление на рассмотрении или согласованное снимает рамку', () => {
    expect(run([day('2026-11-14')], [request({ status: 'pending' })]).size).toBe(0);
    expect(run([day('2026-11-14')], [request({ status: 'approved' })]).size).toBe(0);
    expect(run([day('2026-11-14')], [request({
      request_type: 'time_correction', status: 'pending', correction_date: '2026-11-14',
    })]).size).toBe(0);
  });

  it('отклонённое или отменённое — рамка остаётся', () => {
    expect(run([day('2026-11-14')], [request({ status: 'rejected' })]).size).toBe(1);
    expect(run([day('2026-11-14')], [request({ status: 'cancelled' })]).size).toBe(1);
  });

  it('другие типы заявлений рамку не снимают', () => {
    expect(run([day('2026-11-14')], [request({ request_type: 'remote' })]).size).toBe(1);
  });

  it('«Работа в выходной» по выбранным дням снимает только их, а не весь период', () => {
    const filed = request({ start_date: '2026-11-07', end_date: '2026-11-21', selected_dates: ['2026-11-07', '2026-11-21'] });
    const hints = run([day('2026-11-07'), day('2026-11-14'), day('2026-11-21')], [filed]);
    expect([...hints.keys()]).toEqual(['2026-11-14']);
  });

  it('«Работа в выходной» периодом снимает дни периода', () => {
    const filed = request({ start_date: '2026-11-14', end_date: '2026-11-15' });
    const hints = run([day('2026-11-14'), day('2026-11-15'), day('2026-11-21')], [filed]);
    expect([...hints.keys()]).toEqual(['2026-11-21']);
  });

  it('без сотрудника или без поля в ответе — пусто', () => {
    expect(buildWeekendApprovalHints({
      weekendMissing: [day('2026-11-14')], employeeId: null, monthKey: '2026-11', todayIso: '2026-12-04', requests: [],
    }).size).toBe(0);
    expect(buildWeekendApprovalHints({
      weekendMissing: undefined, employeeId: EMPLOYEE_ID, monthKey: '2026-11', todayIso: '2026-12-04', requests: [],
    }).size).toBe(0);
  });
});
