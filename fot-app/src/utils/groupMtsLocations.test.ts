import { describe, it, expect } from 'vitest';
import type { IMtsLocation, IMtsZoneCheck } from '../services/mtsService';
import { groupMtsLocations } from './groupMtsLocations';
import { countZoneStatuses, formatDistance, isZoneCheckUnavailable, zoneCheckText, zoneFilterValue } from './mtsZoneCheck';

const check = (status: IMtsZoneCheck['status'], distanceM: number | null = null): IMtsZoneCheck => ({
  status, distanceM, zoneName: distanceM === null ? null : 'Офисная зона',
});

const loc = (id: number, lat: number | null, lng: number | null, zoneCheck: IMtsZoneCheck | null = check('none')): IMtsLocation => ({
  subscriberID: id, locationDate: '2026-11-30T12:00:00', latitude: lat, longitude: lng,
  accuracy: 300, address: null, state: null, source: null, zoneCheck,
});

describe('groupMtsLocations', () => {
  it('точки по одной вышке — одна группа, тревожные первыми, цвет по самому тревожному', () => {
    const groups = groupMtsLocations([
      loc(1, 55.75201, 37.61751, check('near', 0)),
      loc(2, 55.75202, 37.61749, check('far', 3200)),
      loc(3, 55.75199, 37.6175, check('unsure', 1100)),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map(i => i.subscriberID)).toEqual([2, 3, 1]);
    expect(groups[0].worst).toBe('far');
  });

  it('одиночная точка — своя группа; без координат — не на карте', () => {
    const groups = groupMtsLocations([loc(1, 55.75, 37.61), loc(2, 55.80, 37.70, null), loc(3, null, null)]);
    expect(groups.map(g => g.items.length)).toEqual([1, 1]);
    expect(groups.map(g => g.worst)).toEqual(['none', 'none']);
  });
});

describe('mtsZoneCheck', () => {
  it('подписи фильтра и текста метки', () => {
    expect(zoneFilterValue(check('far', 3200))).toBe('🔴 Дальше 1 км');
    expect(zoneFilterValue(check('none'))).toBe('—');
    expect(zoneFilterValue(null)).toBe('—');
    expect(zoneCheckText(check('near', 0), 300)).toBe('в зоне «Офисная зона»');
    expect(zoneCheckText(check('far', 3200), 300)).toBe('3,2 км до «Офисная зона»');
    expect(zoneCheckText(check('unsure', 1100), 500)).toBe('1,1 км до «Офисная зона», неточно ±500 м');
    expect(zoneCheckText(check('none'), 300)).toBeNull();
    expect(formatDistance(450)).toBe('450 м');
  });

  it('сбой проверки — «недоступна», а не ноль; счётчики far/unsure', () => {
    expect(isZoneCheckUnavailable([loc(1, 1, 1, null), loc(2, 1, 1, null)])).toBe(true);
    expect(isZoneCheckUnavailable([loc(1, 1, 1, null), loc(2, 1, 1, check('none'))])).toBe(false);
    expect(isZoneCheckUnavailable([])).toBe(false);
    expect(countZoneStatuses([loc(1, 1, 1, check('far', 2000)), loc(2, 1, 1, check('unsure', 1200)), loc(3, 1, 1, check('far', 5000))]))
      .toEqual({ far: 2, unsure: 1 });
  });
});
