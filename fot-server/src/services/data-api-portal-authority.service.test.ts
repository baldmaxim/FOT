import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret, TOTP } from 'otpauth';

// Полномочия на ключ с доступом к учёткам портала (миграция 410): админ, охват «вся организация» строго (сбой — «нет»),
// и настоящий код 2FA по своему секрету — независимо от LOGIN_2FA_ENABLED / CRITICAL_2FA_ENABLED и флага в токене.

const h = vi.hoisted(() => ({
  profile: null as { two_factor_enabled: boolean | null; totp_secret: string | null } | null,
  orgWide: true as boolean | Error,
}));

vi.mock('../config/postgres.js', () => ({
  queryOne: vi.fn(async () => h.profile),
  query: vi.fn(async () => []),
}));
vi.mock('./presence-view-access.service.js', () => ({
  isStrictOrgWide: vi.fn(async () => {
    if (h.orgWide instanceof Error) throw h.orgWide;
    return h.orgWide;
  }),
}));

const { encryptionService } = await import('./encryption.service.js');
const {
  assertPortalKeyAuthority,
  DataApiKeyChangeError,
  PORTAL_KEY_ADMIN_ONLY,
  TWO_FACTOR_INVALID,
  TWO_FACTOR_REQUIRED,
  TWO_FACTOR_SETUP_REQUIRED,
} = await import('./data-api-portal-authority.service.js');

const SECRET = new Secret({ size: 20 }).base32;
const currentCode = (): string => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(SECRET) }).generate();
const ADMIN = { userId: '11111111-1111-4111-8111-111111111111', isAdmin: true, roleCode: 'admin' };

const codeOf = async (promise: Promise<void>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (err) {
    if (err instanceof DataApiKeyChangeError) return `${err.status}:${err.code}`;
    throw err;
  }
};

beforeEach(() => {
  h.profile = { two_factor_enabled: true, totp_secret: encryptionService.encrypt(SECRET) };
  h.orgWide = true;
});

describe('assertPortalKeyAuthority', () => {
  it('админ «вся организация» с верным кодом — можно', async () => {
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, currentCode()))).toBeNull();
  });

  it('не админ (редактор «API-доступа» по персональной галочке) — 403, даже с верным кодом', async () => {
    expect(await codeOf(assertPortalKeyAuthority({ ...ADMIN, isAdmin: false, roleCode: 'hr' }, currentCode())))
      .toBe(`403:${PORTAL_KEY_ADMIN_ONLY}`);
  });

  it('админ с ограничением по компании — 403', async () => {
    h.orgWide = false;
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, currentCode()))).toBe(`403:${PORTAL_KEY_ADMIN_ONLY}`);
  });

  it('2FA не включена — 403 «включите 2FA», код не спрашивается', async () => {
    h.profile = { two_factor_enabled: false, totp_secret: null };
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, '123456'))).toBe(`403:${TWO_FACTOR_SETUP_REQUIRED}`);
    h.profile = { two_factor_enabled: true, totp_secret: null };
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, '123456'))).toBe(`403:${TWO_FACTOR_SETUP_REQUIRED}`);
  });

  it('без кода — 403 «введите код»; неверный и не из 6 цифр — 403 «неверный код»', async () => {
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, undefined))).toBe(`403:${TWO_FACTOR_REQUIRED}`);
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, '  '))).toBe(`403:${TWO_FACTOR_REQUIRED}`);
    const wrong = currentCode() === '000000' ? '111111' : '000000';
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, wrong))).toBe(`403:${TWO_FACTOR_INVALID}`);
    expect(await codeOf(assertPortalKeyAuthority(ADMIN, '12345a'))).toBe(`403:${TWO_FACTOR_INVALID}`);
  });

  it('сбой проверки охвата — отказ, а не пропуск', async () => {
    h.orgWide = new Error('db down');
    await expect(assertPortalKeyAuthority(ADMIN, currentCode())).rejects.toThrow('db down');
  });
});
