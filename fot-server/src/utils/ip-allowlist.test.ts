import { describe, expect, it } from 'vitest';
import {
  AllowedIpsError,
  hasAllowedIps,
  isIpAllowed,
  MAX_ALLOWED_IPS,
  normalizeIp,
  sanitizeAllowedIps,
} from './ip-allowlist.js';

// Разрешённые IP ключа data-API (миграция 410): точные адреса, IPv4 в виде ::ffff:, разные записи IPv6.

describe('normalizeIp', () => {
  it('IPv4 как есть, ::ffff:IPv4 → IPv4, IPv6 строчными, мусор → null', () => {
    expect(normalizeIp(' 213.171.26.249 ')).toBe('213.171.26.249');
    expect(normalizeIp('::ffff:213.171.26.249')).toBe('213.171.26.249');
    expect(normalizeIp('2001:DB8::1')).toBe('2001:db8::1');
    expect(normalizeIp('213.171.26.0/24')).toBeNull();
    expect(normalizeIp('localhost')).toBeNull();
    expect(normalizeIp(undefined)).toBeNull();
  });
});

describe('sanitizeAllowedIps', () => {
  it('без повторов (в том числе ::ffff: и другая запись IPv6), пустые строки пропускает', () => {
    expect(sanitizeAllowedIps(['213.171.26.249', '::ffff:213.171.26.249', '', '2001:db8::1', '2001:0db8:0:0::1']))
      .toEqual(['213.171.26.249', '2001:db8::1']);
  });

  it('пустой список и null → null (без ограничения)', () => {
    expect(sanitizeAllowedIps([])).toBeNull();
    expect(sanitizeAllowedIps(['  '])).toBeNull();
    expect(sanitizeAllowedIps(null)).toBeNull();
  });

  it('подсеть и имя хоста — ошибка, а не молчаливый пропуск', () => {
    expect(() => sanitizeAllowedIps(['213.171.26.0/24'])).toThrow(AllowedIpsError);
    expect(() => sanitizeAllowedIps(['auth.example'])).toThrow(AllowedIpsError);
  });

  it(`больше ${MAX_ALLOWED_IPS} адресов — ошибка`, () => {
    const many = Array.from({ length: MAX_ALLOWED_IPS + 1 }, (_, i) => `10.0.0.${i + 1}`);
    expect(() => sanitizeAllowedIps(many)).toThrow(AllowedIpsError);
  });
});

describe('isIpAllowed', () => {
  it('список не задан или пуст — без ограничения, как у ключей до миграции', () => {
    expect(isIpAllowed(null, '1.2.3.4')).toBe(true);
    expect(isIpAllowed([], '1.2.3.4')).toBe(true);
    expect(hasAllowedIps([])).toBe(false);
  });

  it('адрес из списка — пускает, в том числе ::ffff: и другая запись IPv6', () => {
    expect(isIpAllowed(['213.171.26.249'], '213.171.26.249')).toBe(true);
    expect(isIpAllowed(['213.171.26.249'], '::ffff:213.171.26.249')).toBe(true);
    expect(isIpAllowed(['2001:db8::1'], '2001:0DB8:0:0::1')).toBe(true);
  });

  it('чужой адрес и неизвестный адрес при заданном списке — не пускает', () => {
    expect(isIpAllowed(['213.171.26.249'], '213.171.26.250')).toBe(false);
    expect(isIpAllowed(['213.171.26.249'], undefined)).toBe(false);
    expect(isIpAllowed(['213.171.26.249'], 'garbage')).toBe(false);
  });
});
