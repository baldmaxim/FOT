import { describe, expect, it } from 'vitest';
import {
  normalizeHistoryRow,
  type ITimesheetOfficeHistoryRow,
} from './timesheet-office-history.normalize.js';
import type { ISkudObjectInfo } from './employee-timesheet-object.service.js';

const WAVE = '9f240764-c8b8-401d-9c92-d257b30afc23';
const EVENTS = '20479cb6-fee5-4996-be15-3dd05f6b930d';
const OBJECTS = new Map<string, ISkudObjectInfo>([
  [WAVE, { id: WAVE, name: 'ЖК Wave', alt_name: null, is_active: true }],
  [EVENTS, { id: EVENTS, name: 'ЖК События 6.2', alt_name: null, is_active: true }],
]);

const row = (patch: Partial<ITimesheetOfficeHistoryRow>): ITimesheetOfficeHistoryRow => ({
  id: 1,
  idx: 0,
  at: '2026-12-02T11:33:26.565Z',
  action: 'TIMESHEET_OFFICE_UPDATED',
  entity_type: 'employee',
  entity_id: '1492',
  d: {},
  c: null,
  employee_id: 1492,
  employee_name: 'Рацкевич Сергей Юрасович',
  employee_department: 'Участок',
  department_id: null,
  department_name: null,
  author: 'Пашаева Луарат Рамазановна',
  p_to_mode: null,
  p_to_object_id: null,
  p_label: null,
  p_hours: null,
  p_period: null,
  p_reason: null,
  ...patch,
});

describe('normalizeHistoryRow', () => {
  it('личное назначение объекта: было → стало, автор, период', () => {
    const entry = normalizeHistoryRow(row({
      d: {
        via: 'personal', action: 'add', old_mode: 'object', old_object_id: EVENTS, old_set_by: 'auto',
        new_mode: 'object', new_object_id: WAVE, new_set_by: null, valid_from: '2026-12', valid_to: null,
      },
    }), OBJECTS);
    expect(entry).toMatchObject({
      key: '1:0',
      kind: 'pin_set',
      before: 'ЖК События 6.2',
      after: 'ЖК Wave',
      author: 'Пашаева Луарат Рамазановна',
      valid: { from: '2026-12', to: null },
      employee: { id: 1492, full_name: 'Рацкевич Сергей Юрасович', department: 'Участок' },
    });
  });

  it('снятие назначения склеено с пересчётом по часам той же транзакции', () => {
    const entry = normalizeHistoryRow(row({
      d: {
        via: 'personal', action: 'remove', old_mode: 'object', old_object_id: WAVE, old_set_by: null,
        new_mode: 'object', new_object_id: WAVE, new_set_by: 'auto',
      },
      p_to_mode: 'object',
      p_to_object_id: EVENTS,
      p_label: 'ЖК События 6.2',
      p_hours: '146.88',
      p_period: { start: '2026-12-01', end: '2026-12-16' },
      p_reason: 'office_removed',
    }), OBJECTS);
    expect(entry).toMatchObject({
      kind: 'pin_removed',
      before: 'ЖК Wave',
      after: 'ЖК События 6.2',
      hours: 146.88,
      hours_period: { start: '2026-12-01', end: '2026-12-16' },
    });
  });

  it('снятие без пересчёта: по часам вышел тот же объект', () => {
    const entry = normalizeHistoryRow(row({
      d: { via: 'personal', action: 'remove', old_mode: 'current_activity', old_object_id: null, new_mode: 'current_activity' },
    }), OBJECTS);
    expect(entry).toMatchObject({ kind: 'pin_removed', before: 'Офис', after: 'Офис', hours: null });
  });

  it('срок назначения истёк — отдельный вид, период назначения — «было»', () => {
    const entry = normalizeHistoryRow(row({
      author: null,
      d: {
        via: 'personal', action: 'remove', reason: 'period_expired', old_mode: 'object', old_object_id: WAVE,
        valid_from: '2026-11', valid_to: '2026-11',
      },
    }), OBJECTS);
    expect(entry).toMatchObject({ kind: 'pin_expired', author: null, valid_before: { from: '2026-11', to: '2026-11' } });
  });

  it('автоматика: пачка по часам — объект, часы, период; удалённый объект — подпись из пачки', () => {
    const entry = normalizeHistoryRow(row({
      id: 288278,
      idx: 2,
      action: 'TIMESHEET_OBJECT_AUTO_ASSIGNED',
      entity_id: 'auto:2026-12-01..2026-12-16',
      author: null,
      d: { reason: 'current_month', period: { start: '2026-12-01', end: '2026-12-16' } },
      c: {
        id: 1492, from_mode: 'object', from_object_id: EVENTS, to_mode: 'object',
        to_object_id: 'deadbeef-0000-0000-0000-000000000000', label: 'ЖК Старый', hours: 38.53, frozen: false,
      },
    }), OBJECTS);
    expect(entry).toMatchObject({
      key: '288278:2',
      kind: 'auto',
      reason: 'current_month',
      month: null,
      before: 'ЖК События 6.2',
      after: 'ЖК Старый',
      hours: 38.53,
      hours_period: { start: '2026-12-01', end: '2026-12-16' },
    });
  });

  it('фиксация месяца — месяц по периоду часов', () => {
    const entry = normalizeHistoryRow(row({
      action: 'TIMESHEET_OBJECT_AUTO_ASSIGNED',
      author: null,
      d: { reason: 'month_freeze', period: { start: '2026-11-01', end: '2026-11-30' } },
      c: { id: 1492, from_mode: null, to_mode: 'skud' },
    }), OBJECTS);
    expect(entry).toMatchObject({ kind: 'auto', reason: 'month_freeze', month: '2026-11', before: 'не задан', after: 'По СКУД' });
  });

  it('«Рабочие — по СКУД»: frozen — с месяцем, live — без', () => {
    const base = { action: 'TIMESHEET_OBJECT_AUTO_ASSIGNED', author: null, d: { reason: 'workers_skud', month: '2026-09-01' } };
    expect(normalizeHistoryRow(row({ ...base, c: { id: 1, to_mode: 'skud', frozen: true } }), OBJECTS)?.month).toBe('2026-09');
    expect(normalizeHistoryRow(row({ ...base, c: { id: 1, to_mode: 'skud', frozen: false } }), OBJECTS)?.month).toBeNull();
  });

  it('задним числом и перенос начала — месяц из frozen_month', () => {
    const frozen = normalizeHistoryRow(row({
      d: { via: 'personal', frozen_month: '2026-11', old_mode: 'object', old_object_id: EVENTS, new_mode: 'current_activity' },
    }), OBJECTS);
    expect(frozen).toMatchObject({ kind: 'frozen_month', month: '2026-11', before: 'ЖК События 6.2', after: 'Офис' });
    const moved = normalizeHistoryRow(row({
      d: { via: 'department', action: 'start_moved', frozen_month: '2026-11', reason: 'hours', old_mode: 'current_activity', new_mode: 'object', new_object_id: WAVE },
    }), OBJECTS);
    expect(moved).toMatchObject({ kind: 'start_moved', month: '2026-11', before: 'Офис', after: 'ЖК Wave' });
  });

  it('«Офис» отдела по сотруднику — department_rule с отделом', () => {
    const entry = normalizeHistoryRow(row({
      department_id: 'd1', department_name: 'Гарантийный отдел',
      d: { via: 'department', reason: 'window', department_id: 'd1', old_mode: 'skud', new_mode: 'current_activity' },
    }), OBJECTS);
    expect(entry).toMatchObject({
      kind: 'department_rule', before: 'По СКУД', after: 'Офис', department: { id: 'd1', name: 'Гарантийный отдел' },
    });
  });

  it('строки отдела: «Офис» включён, снят, истёк, период', () => {
    const dept = { entity_type: 'org_department', entity_id: 'd1', employee_id: null, department_id: 'd1', department_name: 'Гарантийный отдел' };
    expect(normalizeHistoryRow(row({ ...dept, d: { office: true, valid_from: '2026-12', valid_to: null } }), OBJECTS))
      .toMatchObject({ kind: 'office_on', employee: null, valid: { from: '2026-12', to: null } });
    expect(normalizeHistoryRow(row({ ...dept, d: { office: false } }), OBJECTS)).toMatchObject({ kind: 'office_off' });
    expect(normalizeHistoryRow(row({ ...dept, d: { office: false, reason: 'period_expired', valid_from: '2026-10', valid_to: '2026-11' } }), OBJECTS))
      .toMatchObject({ kind: 'office_expired', valid_before: { from: '2026-10', to: '2026-11' } });
    expect(normalizeHistoryRow(row({
      ...dept, d: { office: true, action: 'period', old_valid_from: '2026-12', old_valid_to: null, valid_from: '2026-11', valid_to: '2027-01' },
    }), OBJECTS)).toMatchObject({
      kind: 'office_period', valid_before: { from: '2026-12', to: null }, valid: { from: '2026-11', to: '2027-01' },
    });
  });

  it('«По графику»: отметка, снятие, смена даты', () => {
    expect(normalizeHistoryRow(row({ d: { via: 'schedule', action: 'add', date_from: '2026-11-01' } }), OBJECTS))
      .toMatchObject({ kind: 'schedule_add', date_from: '2026-11-01' });
    expect(normalizeHistoryRow(row({ d: { via: 'schedule', action: 'remove', date_from: '2026-11-01', date_to: '2026-11-30' } }), OBJECTS))
      .toMatchObject({ kind: 'schedule_remove', date_from: '2026-11-01', date_to: '2026-11-30' });
    expect(normalizeHistoryRow(row({ d: { via: 'schedule', action: 'date_from', old_date_from: '2026-12-01', date_from: '2026-11-15' } }), OBJECTS))
      .toMatchObject({ kind: 'schedule_date', date_from_before: '2026-12-01', date_from: '2026-11-15' });
  });

  it('старый выбор сентября — legacy_self / legacy_manager', () => {
    expect(normalizeHistoryRow(row({
      action: 'TIMESHEET_OBJECT_SELF_SELECTED', d: { old_mode: null, new_mode: 'object', new_object_id: WAVE },
    }), OBJECTS)).toMatchObject({ kind: 'legacy_self', before: 'не задан', after: 'ЖК Wave' });
    expect(normalizeHistoryRow(row({
      action: 'TIMESHEET_OBJECT_MANAGER_SELECTED', d: { old_mode: 'skud', new_mode: 'current_activity' },
    }), OBJECTS)).toMatchObject({ kind: 'legacy_manager', before: 'По СКУД', after: 'Офис' });
  });

  it('незнакомая запись окна — null', () => {
    expect(normalizeHistoryRow(row({ d: { via: 'schedule', action: 'unknown' } }), OBJECTS)).toBeNull();
    expect(normalizeHistoryRow(row({ entity_type: 'org_department', employee_id: null, d: {} }), OBJECTS)).toBeNull();
  });
});
