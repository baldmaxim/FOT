import { describe, expect, it } from 'vitest';

import {
  aggregateObjectDays,
  siteOnObject,
  type ISiteDaysByObject,
} from './staff-deduction-distribution-days.service.js';

// «Питание на участок» (406): дни по объекту из строк «Единого 1С» бригад — объединение дат по бригадам, по бригадам
// отдельно, строки без дней не дают объекта; выбор объекта оставляет только рабочих с днями на нём.

const DOM = 'dom-56';
const STORIES = 'stories';

describe('aggregateObjectDays', () => {
  it('A → Б → A на одном объекте: даты объединяются, по бригадам — отдельно, часы складываются', () => {
    const result = aggregateObjectDays([
      { employeeId: 1, objectId: DOM, brigadeId: 'A', dayNumbers: [1, 2, 3, 20, 21], hours: 55 },
      { employeeId: 1, objectId: DOM, brigadeId: 'B', dayNumbers: [10, 11, 3], hours: 33 },
    ]);
    expect(result.get(1)).toEqual({ [DOM]: { days: 7, brigade_days: { A: 5, B: 3 }, hours: 88 } });
  });

  it('два объекта у одного человека — каждый со своими днями; строка без дней объекта не даёт', () => {
    const result = aggregateObjectDays([
      { employeeId: 7, objectId: DOM, brigadeId: 'A', dayNumbers: [1, 2, 3], hours: 33 },
      { employeeId: 7, objectId: STORIES, brigadeId: 'A', dayNumbers: [4, 5], hours: 22 },
      { employeeId: 8, objectId: STORIES, brigadeId: 'A', dayNumbers: [], hours: 0 },
    ]);
    expect(result.get(7)).toEqual({
      [DOM]: { days: 3, brigade_days: { A: 3 }, hours: 33 },
      [STORIES]: { days: 2, brigade_days: { A: 2 }, hours: 22 },
    });
    expect(result.has(8)).toBe(false);
  });
});

describe('siteOnObject', () => {
  const site: ISiteDaysByObject = {
    brigades: [],
    supervisor_ids: [52],
    objects: [
      { object_id: DOM, name: 'ЖК Дом 56', days: 23, workers: 2 },
      { object_id: STORIES, name: 'ЖК Stories', days: 25, workers: 1 },
    ],
    workers: [
      {
        employee_id: 1, full_name: 'Асадбоев Б.', employment_status: 'active', dismissal_date: null, transfers_check: false,
        objects: { [DOM]: { days: 20, brigade_days: { A: 20 }, hours: 218 }, [STORIES]: { days: 3, brigade_days: { A: 3 }, hours: 30 } },
      },
      {
        employee_id: 2, full_name: 'Мамасидиков Ж.', employment_status: 'active', dismissal_date: null, transfers_check: true,
        objects: { [DOM]: { days: 3, brigade_days: { A: 3 }, hours: 32 }, [STORIES]: { days: 22, brigade_days: { A: 22 }, hours: 242 } },
      },
    ],
  };

  it('дни и бригады — только выбранного объекта', () => {
    expect(siteOnObject(site, STORIES).workers.map(worker => [worker.employee_id, worker.days, worker.hours, worker.transfers_check]))
      .toEqual([[1, 3, 30, false], [2, 22, 242, true]]);
    expect(siteOnObject(site, DOM).workers[0]).toEqual({
      employee_id: 1, full_name: 'Асадбоев Б.', employment_status: 'active', dismissal_date: null, transfers_check: false,
      days: 20, brigade_days: { A: 20 }, hours: 218,
    });
  });

  it('нет дней на объекте или объекта нет — рабочих нет', () => {
    expect(siteOnObject(site, 'other').workers).toEqual([]);
    expect(siteOnObject(site, null)).toEqual({ brigades: [], supervisor_ids: [52], workers: [] });
  });
});
