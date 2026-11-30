import { describe, it, expect } from 'vitest';
import type { IMtsSkudPass, IMtsZoneCheck } from '../services/mtsService';
import { effectiveZoneCheck, skudObjectLabel, skudPassTimeLabel, zoneCheckText } from './mtsZoneCheck';

const pass = (at: string, direction: string | null = 'entry', objectNames = ['ЖК Wave']): IMtsSkudPass => ({
  subscriberId: 1, objectNames, direction, at,
});
const far: IMtsZoneCheck = {
  status: 'far', distanceM: 3200, zoneName: 'ЖК Wave — зона МТС', entryAt: '2026-11-30T05:12:00.000Z', pending: false,
};

describe('столбец «Объект»', () => {
  it('название: нет прохода — «—», турникет без объекта, два объекта через « / »', () => {
    expect(skudObjectLabel(undefined)).toBe('—');
    expect(skudObjectLabel(pass('2026-11-30T05:12:00Z', 'entry', []))).toBe('без объекта');
    expect(skudObjectLabel(pass('2026-11-30T05:12:00Z', 'entry', ['А', 'Б']))).toBe('А / Б');
  });

  it('время по МСК: сегодня, вчера, раньше', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    expect(skudPassTimeLabel(pass('2026-11-30T05:12:00Z'), now)).toBe('вход 08:12');
    expect(skudPassTimeLabel(pass('2026-11-29T17:05:00Z', 'exit'), now)).toBe('выход вчера 20:05');
    expect(skudPassTimeLabel(pass('2026-11-28T17:05:00Z'), now)).toBe('вход 28.11 20:05');
    // 22:30 UTC — уже следующие сутки по МСК.
    expect(skudPassTimeLabel(pass('2026-11-29T22:30:00Z'), now)).toBe('вход 01:30');
  });
});

describe('гашение цвета по проходу', () => {
  it('выход или вход новее того, по которому считали, — без цвета; тот же вход или нет прохода — как есть', () => {
    expect(effectiveZoneCheck(far, pass('2026-11-30T09:00:00Z', 'exit'))?.status).toBe('none');
    expect(effectiveZoneCheck(far, pass('2026-11-30T09:00:00Z', 'entry'))?.status).toBe('none');
    expect(effectiveZoneCheck(far, pass('2026-11-30T05:12:00Z', 'entry'))).toBe(far);
    expect(effectiveZoneCheck(far, undefined)).toBe(far);
    expect(effectiveZoneCheck(null, pass('2026-11-30T09:00:00Z', 'exit'))).toBeNull();
  });

  it('первая дальняя при подтверждении двумя — «ждём подтверждения»', () => {
    expect(zoneCheckText({ ...far, status: 'unsure', pending: true }, 300)).toBe('3,2 км до «ЖК Wave — зона МТС», ждём подтверждения');
  });
});
