import { describe, expect, it } from 'vitest';
import { planFrozenRevert, type IFrozenRevertRow } from './timesheet-office-frozen-revert.js';
import type { ITimesheetObjectHours } from './employee-timesheet-object.service.js';

// План отката прошлого месяца при сдвиге начала назначения позже: порядок ночи без назначения.

const DOM = '00000000-0000-0000-0000-0000000000a1';
const ZIL = '00000000-0000-0000-0000-0000000000a2';

const row = (over: Partial<IFrozenRevertRow> = {}): IFrozenRevertRow => ({
  employee_id: 1,
  full_name: 'Сотрудник',
  mode: 'object',
  object_id: DOM,
  set_by: null,
  worker: false,
  office_department: false,
  before: null,
  ...over,
});

const tops = (entries: Array<[number, ITimesheetObjectHours[]]>) => new Map(entries);
const zil: ITimesheetObjectHours = { value: ZIL, label: 'ЖК Зил', objectId: ZIL, hours: 120 };
const office: ITimesheetObjectHours = { value: 'office', label: 'Офис', objectId: null, hours: 160 };

describe('planFrozenRevert', () => {
  it('«Офис» отдела в этом месяце — «Офис», даже рабочему и при часах на объекте', () => {
    expect(planFrozenRevert([row({ office_department: true, worker: true })], tops([[1, [zil]]]))).toEqual([
      expect.objectContaining({ toMode: 'current_activity', toObjectId: null, reason: 'office_department' }),
    ]);
  });

  it('рабочий — «По СКУД» независимо от часов', () => {
    expect(planFrozenRevert([row({ worker: true })], tops([[1, [zil]]]))).toEqual([
      expect.objectContaining({ toMode: 'skud', toObjectId: null, reason: 'worker' }),
    ]);
  });

  it('часы: первый объект; «Офис» по часам — current_activity без объекта', () => {
    expect(planFrozenRevert([row()], tops([[1, [zil, office]]]))).toEqual([
      expect.objectContaining({ fromMode: 'object', fromObjectId: DOM, toMode: 'object', toObjectId: ZIL, reason: 'hours' }),
    ]);
    expect(planFrozenRevert([row()], tops([[1, [office]]]))).toEqual([
      expect.objectContaining({ toMode: 'current_activity', toObjectId: null, reason: 'hours' }),
    ]);
  });

  it('часов нет — строка позапрошлого месяца, нет и её — объект прежний, но от авто', () => {
    expect(planFrozenRevert([row({ before: { mode: 'current_activity', object_id: null } })], tops([]))).toEqual([
      expect.objectContaining({ toMode: 'current_activity', toObjectId: null, reason: 'previous_month' }),
    ]);
    expect(planFrozenRevert([row()], tops([]))).toEqual([
      expect.objectContaining({ fromSetBy: null, toMode: 'object', toObjectId: DOM, reason: 'same_object' }),
    ]);
  });

  it('строка уже такая и от авто — не изменение (повтор — no-op)', () => {
    expect(planFrozenRevert([row({ set_by: 'auto', object_id: ZIL })], tops([[1, [zil]]]))).toEqual([]);
    expect(planFrozenRevert([row({ set_by: 'auto' })], tops([]))).toEqual([]);
    expect(planFrozenRevert([row({ set_by: 'auto', mode: 'skud', object_id: null, worker: true })], tops([]))).toEqual([]);
  });
});
