import { describe, it, expect } from 'vitest';
import { haversineMeters, validatePolygon, type IGeoPoint } from './mts-geofence-geometry.js';
import type { ISkudPassEvent, IZoneObjectRef } from './mts-zone-check.rules.js';
import {
  buildVisits,
  buildZoneCenter,
  chooseObjectActions,
  chooseRadius,
  circleRing,
  isEligible,
  sliceStats,
  type IObjectVisit,
  type ISliceStats,
  type IVisitPoint,
  type IVisitWithPoints,
  type IZoneVariant,
} from './mts-object-zones.js';

const msk = (value: string): Date => new Date(`${value.replace(' ', 'T')}:00+03:00`);
const BASE: IGeoPoint = { lat: 55.75, lng: 37.6 };
const north = (metres: number): IGeoPoint => ({ lat: BASE.lat + metres / 111_195, lng: BASE.lng });

const objects = new Map<string, IZoneObjectRef[]>([
  ['КПП Wave', [{ id: 'wave', name: 'ЖК Wave' }]],
  ['КПП Юг', [{ id: 'south', name: 'ЖК Юг' }]],
  ['КПП общий', [{ id: 'wave', name: 'ЖК Wave' }, { id: 'south', name: 'ЖК Юг' }]],
]);
const ev = (when: string, direction: string, accessPoint = 'КПП Wave'): ISkudPassEvent => ({ at: msk(when), direction, accessPoint });
const isInternal = (point: string) => point === 'Внутр. дверь';

describe('buildVisits', () => {
  it('вход → выход: закрытый визит; внутренняя дверь не обрывает; вход через турникет двух объектов — не визит', () => {
    const visits = buildVisits(1, [
      ev('2026-11-30 09:00', 'entry'),
      ev('2026-11-30 10:00', 'exit', 'Внутр. дверь'),
      ev('2026-11-30 18:00', 'exit'),
      ev('2026-12-01 09:00', 'entry', 'КПП общий'),
    ], isInternal, objects);
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ objectId: 'wave', closed: true });
    expect(visits[0].endAt.getTime()).toBe(msk('2026-11-30 18:00').getTime());
  });

  it('вход → вход на другой объект: визит обрезан вторым входом и не «закрыт»; без прохода — 16 ч', () => {
    const visits = buildVisits(1, [ev('2026-11-30 09:00', 'entry'), ev('2026-11-30 13:00', 'entry', 'КПП Юг')], isInternal, objects);
    expect(visits.map(v => [v.objectId, v.closed])).toEqual([['wave', false], ['south', false]]);
    expect(visits[0].endAt.getTime()).toBe(msk('2026-11-30 13:00').getTime());
    expect(visits[1].endAt.getTime()).toBe(msk('2026-12-01 05:00').getTime());
  });
});

const point = (employeeId: number, p: IGeoPoint, when = '2026-11-30 09:10', accuracy: number | null = 100): IVisitPoint => ({
  employeeId, at: msk(when), point: p, accuracy,
});

describe('buildZoneCenter', () => {
  it('медиана по людям: один человек с сотней точек не перевешивает; человек дальше 3 км — выброс', () => {
    const points = [
      point(1, BASE), point(2, north(20)), point(3, north(-20)),
      ...Array.from({ length: 100 }, () => point(4, north(900))),
      point(5, north(5000)),
    ];
    const center = buildZoneCenter(points)!;
    expect(haversineMeters(center.center, BASE)).toBeLessThan(30);
    expect(center.people).toBe(5);
    expect(center.outlierPeople).toBe(1);
  });

  it('кольцо 24-угольник проходит проверку полигона и лежит на заданном радиусе', () => {
    const ring = circleRing(BASE, 400);
    expect(validatePolygon(ring).ok).toBe(true);
    expect(haversineMeters(ring[0], BASE)).toBeCloseTo(400, -1);
  });
});

const visit = (overrides: Partial<IObjectVisit> = {}): IObjectVisit => ({
  employeeId: 1, objectId: 'wave', entryAt: msk('2026-11-30 09:00'), endAt: msk('2026-11-30 18:00'), closed: true, ...overrides,
});
const all = () => true;

describe('sliceStats', () => {
  const zone = [{ name: 'ЖК Wave', ring: circleRing(BASE, 200) }];

  it('красный по одной точке и подтверждённый двумя подряд; промежуточная near сбрасывает; задержка', () => {
    const items: IVisitWithPoints[] = [{
      visit: visit(),
      points: [
        point(1, north(3000), '2026-11-30 10:00'),
        point(1, north(3000), '2026-11-30 10:20'),
        point(1, BASE, '2026-11-30 10:40'),
        point(1, north(3000), '2026-11-30 11:00'),
      ],
    }];
    const stats = sliceStats(items, zone, all);
    expect(stats).toMatchObject({ points: 4, red: 3, redConfirmed: 1, visitsWithFar: 1, visitsWithSecondPoint: 1, confirmDelayMedianMin: 20 });
  });

  it('погрешность: 1,5 км при точности 600 м — не красный', () => {
    const stats = sliceStats([{ visit: visit(), points: [point(1, north(1700), '2026-11-30 10:00', 600)] }], zone, all);
    expect(stats.red).toBe(0);
  });
});

describe('isEligible и chooseRadius', () => {
  const stats = (people: number, points: number, red: number): ISliceStats => ({
    points, red, people, visits: points, days: 5, redConfirmed: 0, visitsWithFar: 0, visitsWithSecondPoint: 0, confirmDelayMedianMin: null,
  });

  it('мало людей или точек — не годен даже при 0 %; больше 5 % — не годен', () => {
    expect(isEligible(stats(7, 100, 0)).ok).toBe(false);
    expect(isEligible(stats(8, 29, 0)).ok).toBe(false);
    expect(isEligible(stats(8, 100, 6)).ok).toBe(false);
    expect(isEligible(stats(8, 100, 5)).ok).toBe(true);
  });

  it('радиус: наименьший из P90/P95/P99, дающий ≤ 5 %, в пределах 150–1000 м', () => {
    const people = Array.from({ length: 20 }, (_, i) => i + 1);
    const buildPoints = people.flatMap(id => [point(id, north(id % 5 === 0 ? 700 : 100))]);
    const center = buildZoneCenter(buildPoints)!;
    const items: IVisitWithPoints[] = people.map(id => ({
      visit: visit({ employeeId: id }),
      points: [point(id, north(id === 20 ? 3500 : 300), '2026-11-30 10:00')],
    }));
    const choice = chooseRadius(center, items, all, 'ЖК Wave — зона МТС');
    expect(choice.radiusM).toBeGreaterThanOrEqual(150);
    expect(choice.radiusM).toBeLessThanOrEqual(1000);
    expect(choice.tried[0].redRate).toBeLessThanOrEqual(0.05);
  });
});

describe('chooseObjectActions', () => {
  const okSlices = { first30Closed: {} as ISliceStats, first30Open: {} as ISliceStats, inShiftClosed: { points: 100, red: 1 } as ISliceStats, inShiftOpen: {} as ISliceStats };
  const badSlices = { ...okSlices, inShiftClosed: { points: 100, red: 20 } as ISliceStats };
  const variant = (kind: IZoneVariant['kind'], eligible: boolean, name = 'зона'): IZoneVariant => ({
    kind, name, geofenceIds: [], slices: eligible ? okSlices : badSlices, eligible, reason: eligible ? null : 'ложных красных 20.0 %',
  });
  const ref = (id: string) => ({ id, name: `Зона ${id}`, geometryMd5: 'md5', updatedAt: '2026-11-30T10:00:00.000Z' });
  const base = { objectId: 'o1', objectName: 'ЖК Wave', address: 'Борисовские Пруды ул.' };
  const own = (eligible: boolean, buildPeople = 20, buildPoints = 200) => ({
    variant: variant('own', eligible, 'ЖК Wave — зона МТС'), ring: circleRing(BASE, 300), radiusM: 300, center: BASE, buildPeople, buildPoints,
  });

  it('годная привязанная — keep, больше ничего', () => {
    expect(chooseObjectActions({ ...base, linked: { variant: variant('linked', true), zones: [ref('z1')] }, drawn: [], own: own(true) }))
      .toEqual([{ type: 'keep', objectId: 'o1', objectName: 'ЖК Wave', geofenceIds: ['z1'] }]);
  });

  it('негодная привязанная — unlink, затем годная нарисованная — link с хешем', () => {
    const actions = chooseObjectActions({
      ...base, linked: { variant: variant('linked', false), zones: [ref('z1')] }, drawn: [{ variant: variant('drawn', true), zone: ref('z2') }], own: own(true),
    });
    expect(actions.map(a => a.type)).toEqual(['unlink', 'link']);
    expect(actions[1]).toMatchObject({ geofenceId: 'z2', geometryMd5: 'md5' });
  });

  it('нарисованная негодна — свой круг; мало данных построения или круг негоден — none с адресом', () => {
    expect(chooseObjectActions({ ...base, linked: null, drawn: [{ variant: variant('drawn', false), zone: ref('z2') }], own: own(true) })
      .map(a => a.type)).toEqual(['create']);
    const few = chooseObjectActions({ ...base, linked: null, drawn: [], own: own(true, 5, 20) });
    expect(few[0]).toMatchObject({ type: 'none', address: 'Борисовские Пруды ул.' });
    expect(chooseObjectActions({ ...base, linked: null, drawn: [], own: own(false) })[0]).toMatchObject({ type: 'none', reason: 'ложных красных 20.0 %' });
    expect(chooseObjectActions({ ...base, linked: null, drawn: [], own: null })[0]).toMatchObject({ type: 'none', reason: 'нет точек МТС после входа' });
  });
});
