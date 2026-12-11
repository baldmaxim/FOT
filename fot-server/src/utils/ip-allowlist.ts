/**
 * Разрешённые IP ключа data-API (миграция 410, allowed_ips): точные адреса IPv4/IPv6, без подсетей.
 * Сравнение — через net.BlockList: он сам приводит IPv6 к одной записи и узнаёт IPv4 в виде ::ffff:a.b.c.d.
 * Та же логика в Python — fot-data-api/app/services/auth.py.
 */
import net from 'node:net';

/** Сколько адресов можно задать ключу. */
export const MAX_ALLOWED_IPS = 20;

const V4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** Адрес к одной записи: без пробелов, ::ffff:a.b.c.d → a.b.c.d, IPv6 — строчными. null — не IP. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const mapped = V4_MAPPED_RE.exec(trimmed);
  const candidate = mapped ? mapped[1] : trimmed;
  const family = net.isIP(candidate);
  if (family === 4) return candidate;
  if (family === 6) return candidate.toLowerCase();
  return null;
}

export class AllowedIpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AllowedIpsError';
  }
}

/**
 * Список из формы → для записи в БД: проверенные адреса без повторов. Пустой список — null (без ограничения).
 * Неверный адрес или больше MAX_ALLOWED_IPS — AllowedIpsError (400 в контроллере).
 */
export function sanitizeAllowedIps(input: readonly string[] | null | undefined): string[] | null {
  if (input == null) return null;
  const result: string[] = [];
  const list = new net.BlockList();
  for (const raw of input) {
    if (typeof raw === 'string' && raw.trim() === '') continue;
    const ip = normalizeIp(raw);
    if (!ip) throw new AllowedIpsError(`Неверный IP-адрес: ${String(raw).slice(0, 64)}`);
    const family = net.isIP(ip) === 4 ? 'ipv4' : 'ipv6';
    if (list.check(ip, family)) continue;
    list.addAddress(ip, family);
    result.push(ip);
  }
  if (result.length > MAX_ALLOWED_IPS) {
    throw new AllowedIpsError(`Не больше ${MAX_ALLOWED_IPS} IP-адресов на ключ`);
  }
  return result.length > 0 ? result : null;
}

/** Задан ли у ключа непустой список адресов. */
export function hasAllowedIps(allowed: readonly string[] | null | undefined): boolean {
  return Array.isArray(allowed) && allowed.some(ip => normalizeIp(ip) !== null);
}

/**
 * Пускать ли запрос с адреса clientIp. Список не задан или пуст — без ограничения (как у ключей до миграции 410).
 * Задан, а адрес клиента неизвестен или не IP — не пускать.
 */
export function isIpAllowed(allowed: readonly string[] | null | undefined, clientIp: string | null | undefined): boolean {
  if (!hasAllowedIps(allowed)) return true;
  const ip = normalizeIp(clientIp);
  if (!ip) return false;
  const list = new net.BlockList();
  for (const entry of allowed ?? []) {
    const normalized = normalizeIp(entry);
    if (!normalized) continue;
    list.addAddress(normalized, net.isIP(normalized) === 4 ? 'ipv4' : 'ipv6');
  }
  return list.check(ip, net.isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}
