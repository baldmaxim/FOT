import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [] as Array<{ employee_id: number; event_at: Date; direction: string | null; access_point: string | null }>,
  sql: '' as string,
}));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async (sql: string) => { state.sql = sql; return state.rows; }),
}));
vi.mock('./skud-travel.service.js', () => ({
  listTravelObjects: vi.fn(async () => [
    { id: 'wave', name: 'ЖК Wave', is_active: true, access_points: ['КПП Wave '] },
    { id: 'old', name: 'Старый объект', is_active: false, access_points: ['КПП Wave'] },
  ]),
}));
vi.mock('./skud-shared.service.js', () => ({
  getInternalAccessPoints: vi.fn(async () => new Set(['Внутр. дверь'])),
}));

import { buildSkudPasses } from './mts-skud-passes.service.js';

describe('buildSkudPasses', () => {
  beforeEach(() => { state.rows = []; });

  it('последний внешний проход по SIM — без точки МТС, внутренняя дверь не считается, неактивный объект не берётся', async () => {
    state.rows = [
      { employee_id: 7, event_at: new Date('2026-11-30T05:12:00Z'), direction: 'entry', access_point: 'КПП Wave' },
      { employee_id: 7, event_at: new Date('2026-11-30T08:00:00Z'), direction: 'exit', access_point: 'Внутр. дверь' },
    ];
    const passes = await buildSkudPasses([{ subscriberId: 100, employeeId: 7 }, { subscriberId: 200, employeeId: 8 }], new Date('2026-11-30T12:00:00Z'));
    expect(passes).toEqual([{ subscriberId: 100, objectNames: ['ЖК Wave'], direction: 'entry', at: '2026-11-30T05:12:00.000Z' }]);
    expect(state.sql).toContain('event_at <= NOW()');
  });

  it('выход через турникет без объекта — последний проход, объекта нет', async () => {
    state.rows = [
      { employee_id: 7, event_at: new Date('2026-11-30T05:12:00Z'), direction: 'entry', access_point: 'КПП Wave' },
      { employee_id: 7, event_at: new Date('2026-11-30T09:00:00Z'), direction: 'exit', access_point: 'Склад' },
    ];
    const [pass] = await buildSkudPasses([{ subscriberId: 100, employeeId: 7 }], new Date('2026-11-30T12:00:00Z'));
    expect(pass).toMatchObject({ direction: 'exit', objectNames: [] });
  });
});
