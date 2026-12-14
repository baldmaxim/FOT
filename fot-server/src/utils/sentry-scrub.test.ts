import { describe, expect, it } from 'vitest';
import type { Event } from '@sentry/node';
import { isSecretBodyUrl, scrubEvent, scrubRequestData } from './sentry-scrub.js';

// Чистка событий Sentry: SDK кладёт сырое тело запроса строкой в request.data и ошибок, и транзакций. Тела входа,
// паролей, 2FA и проверки пароля для единого входа не собираются; остальные чистятся по ключам.

const MARKER = 'MARKER-пароль-5e1a';

describe('isSecretBodyUrl', () => {
  it.each([
    '/api/auth/login',
    '/api/auth/reset-password?x=1',
    '/api/auth/2fa/enable',
    '/api/public/v1/portal-accounts/verify-password',
    '/API/Public/V1/Portal-Accounts/Verify-Password',
    '/api/public/v1/portal-accounts',
    '//api//auth/login',
    '/api/%61uth/login',
    'https://fot.su10.ru/api/auth/login',
    '/api/%E0%A4%A',
  ])('%s — тело не собирается', url => {
    expect(isSecretBodyUrl(url)).toBe(true);
  });

  it.each([
    '/api/employees',
    '/api/authors',
    '/api/public/v1/employees',
    '/api/admin/users',
    'https://fot.su10.ru/api/payroll/fss',
  ])('%s — тело собирается и чистится', url => {
    expect(isSecretBodyUrl(url)).toBe(false);
  });
});

describe('scrubRequestData', () => {
  it('JSON-строка — ключи с секретами вычищаются, остальное остаётся', () => {
    const out = scrubRequestData(JSON.stringify({ id: 'u1', password: MARKER, nested: { totp_code: '123456', ok: 1 } }));
    expect(typeof out).toBe('string');
    expect(out).not.toContain(MARKER);
    expect(out).not.toContain('123456');
    expect(JSON.parse(out as string)).toEqual({ id: 'u1', password: '[Filtered]', nested: { totp_code: '[Filtered]', ok: 1 } });
  });

  it('не JSON (форма, XML, обрезанное тело) — целиком [Filtered]', () => {
    for (const body of [`email=a%40b.c&password=${MARKER}`, `<doc><password>${MARKER}</password></doc>`, `{"password":"${MARKER}`]) {
      expect(scrubRequestData(body)).toBe('[Filtered]');
    }
  });

  it('JSON не объект — [Filtered]; объект — по ключам; пусто — как есть', () => {
    expect(scrubRequestData(JSON.stringify(MARKER))).toBe('[Filtered]');
    expect(scrubRequestData({ password: MARKER })).toEqual({ password: '[Filtered]' });
    expect(scrubRequestData('')).toBe('');
    expect(scrubRequestData(undefined)).toBeUndefined();
  });
});

describe('scrubEvent', () => {
  it('тело секретного пути удаляется из события, даже если SDK его собрал', () => {
    const event = scrubEvent({
      type: 'transaction',
      request: {
        url: 'https://fot.su10.ru/api/public/v1/portal-accounts/verify-password',
        data: JSON.stringify({ id: 'u1', password: MARKER }),
        headers: { authorization: 'Bearer fot_x', 'user-agent': 'keycloak' },
      },
    } as Event);
    expect(event.request?.data).toBeUndefined();
    expect(event.request?.headers).toEqual({ authorization: '[Filtered]', 'user-agent': 'keycloak' });
  });

  it('прочие пути — строковое тело чистится; adaptive-testing — удаляется', () => {
    const plain = scrubEvent({
      request: { url: 'https://fot.su10.ru/api/admin/users', data: JSON.stringify({ email: 'a@b.c', password: MARKER }) },
    } as Event);
    expect(JSON.stringify(plain)).not.toContain(MARKER);
    expect(JSON.parse(plain.request?.data as string)).toEqual({ email: 'a@b.c', password: '[Filtered]' });

    const adaptive = scrubEvent({ request: { url: 'https://fot.su10.ru/api/adaptive-testing/answer', data: { answer: 'x' } } } as Event);
    expect(adaptive.request?.data).toBeUndefined();
  });

  it('extra и contexts — по ключам', () => {
    const event = scrubEvent({ extra: { password: MARKER }, contexts: { app: { token: MARKER } } } as unknown as Event);
    expect(JSON.stringify(event)).not.toContain(MARKER);
  });
});
