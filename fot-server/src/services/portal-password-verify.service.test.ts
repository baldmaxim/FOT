import { beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';

// Проверка пароля учётки для единого входа (миграция 412): «да» только при верном пароле и разрешённом входе, перебор —
// 10 неверных на учётку за 15 минут, попытка засчитывается до сравнения, верный пароль обнуляет счётчик, нет учётки
// или пароля — холостое сравнение. Состояние учётки в БД — portal-password-verify.pg.test.ts.

const h = vi.hoisted(() => ({
  load: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('./portal-accounts-api.service.js', () => ({
  loadPortalAccountForPasswordCheck: (...args: unknown[]) => h.load(...args),
}));
vi.mock('../config/postgres.js', () => ({
  execute: (...args: unknown[]) => h.execute(...args),
}));

const {
  verifyPortalPassword,
  resetPasswordCheckAttemptsForTests,
  PASSWORD_CHECK_MAX_FAILURES,
  PASSWORD_CHECK_WINDOW_MS,
} = await import('./portal-password-verify.service.js');

const ID = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'Верный-пароль 1';
// Низкий cost — тест быстрый; формат тот же $2a$/$2b$, что у входа ФОТ.
const HASH = bcrypt.hashSync(PASSWORD, 4);
const NOW = Date.parse('2026-12-11T12:00:00.000Z');

const credentials = (loginAllowed = true, passwordHash: string | null = HASH) => ({
  account: { id: ID, login_allowed: loginAllowed },
  passwordHash,
});

beforeEach(() => {
  resetPasswordCheckAttemptsForTests();
  h.load.mockReset();
  h.execute.mockReset();
  h.load.mockResolvedValue(credentials());
  h.execute.mockResolvedValue(1);
});

describe('verifyPortalPassword', () => {
  it('верный пароль и вход разрешён — valid, время последнего входа', async () => {
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toEqual({ status: 'checked', valid: true, reason: null, accountExists: true });
    expect(h.load).toHaveBeenCalledWith(ID);
    expect(h.execute).toHaveBeenCalledWith(expect.stringMatching(/last_sign_in_at = now\(\)/), [ID]);
  });

  it('неверный пароль — invalid wrong_password, last_sign_in_at не трогается', async () => {
    expect(await verifyPortalPassword(ID, 'не тот', NOW)).toMatchObject({ valid: false, reason: 'wrong_password' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('пароль без trim: пробел в конце — другой пароль', async () => {
    expect(await verifyPortalPassword(ID, `${PASSWORD} `, NOW)).toMatchObject({ valid: false, reason: 'wrong_password' });
  });

  it('верный пароль, но вход закрыт (уволен, отключён, …) — invalid login_not_allowed', async () => {
    h.load.mockResolvedValue(credentials(false));
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toMatchObject({ valid: false, reason: 'login_not_allowed' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('нет учётки / нет пароля / не bcrypt — invalid с холостым сравнением', async () => {
    const compare = vi.spyOn(bcrypt, 'compare');
    h.load.mockResolvedValue(null);
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toMatchObject({ valid: false, reason: 'not_found', accountExists: false });
    h.load.mockResolvedValue(credentials(true, null));
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toMatchObject({ valid: false, reason: 'no_password', accountExists: true });
    h.load.mockResolvedValue(credentials(true, 'plain-text-password'));
    expect(await verifyPortalPassword(ID, 'plain-text-password', NOW)).toMatchObject({ valid: false, reason: 'no_password' });
    expect(compare).toHaveBeenCalledTimes(3);
    compare.mockRestore();
  });

  it('пароль короче 6 (вход ФОТ такой не принимает) — нет, даже если хэш совпал', async () => {
    h.load.mockResolvedValue(credentials(true, bcrypt.hashSync('abc12', 4)));
    expect(await verifyPortalPassword(ID, 'abc12', NOW)).toMatchObject({ valid: false, reason: 'wrong_password' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('сбой записи last_sign_in_at вход не срывает', async () => {
    h.execute.mockRejectedValue(new Error('db down'));
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toMatchObject({ valid: true });
  });
});

describe('перебор', () => {
  it(`после ${PASSWORD_CHECK_MAX_FAILURES} неверных — locked без обращения к БД, даже с верным паролем`, async () => {
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES; i += 1) {
      expect(await verifyPortalPassword(ID, 'не тот', NOW)).toMatchObject({ status: 'checked', valid: false });
    }
    h.load.mockClear();
    expect(await verifyPortalPassword(ID, PASSWORD, NOW + 1000)).toEqual({
      status: 'locked',
      retryAfterSec: PASSWORD_CHECK_WINDOW_MS / 1000 - 1,
    });
    expect(h.load).not.toHaveBeenCalled();
  });

  it('окно истекло — снова проверяется', async () => {
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES; i += 1) await verifyPortalPassword(ID, 'не тот', NOW);
    expect(await verifyPortalPassword(ID, PASSWORD, NOW + PASSWORD_CHECK_WINDOW_MS)).toMatchObject({ valid: true });
  });

  it('верный пароль обнуляет счётчик (и при закрытом входе)', async () => {
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES - 1; i += 1) await verifyPortalPassword(ID, 'не тот', NOW);
    h.load.mockResolvedValueOnce(credentials(false));
    await verifyPortalPassword(ID, PASSWORD, NOW);
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES; i += 1) {
      expect(await verifyPortalPassword(ID, 'не тот', NOW)).toMatchObject({ status: 'checked' });
    }
    expect(await verifyPortalPassword(ID, 'не тот', NOW)).toMatchObject({ status: 'locked' });
  });

  it('сбой ФОТ попыткой не считается: после 15 ошибок БД верный пароль проходит', async () => {
    h.load.mockRejectedValue(new Error('connection terminated'));
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES + 5; i += 1) {
      await expect(verifyPortalPassword(ID, PASSWORD, NOW)).rejects.toThrow('connection terminated');
    }
    h.load.mockResolvedValue(credentials());
    expect(await verifyPortalPassword(ID, PASSWORD, NOW)).toMatchObject({ status: 'checked', valid: true });
  });

  it('параллельные попытки не проскакивают лимит: засчитываются до сравнения', async () => {
    const results = await Promise.all(
      Array.from({ length: PASSWORD_CHECK_MAX_FAILURES + 5 }, () => verifyPortalPassword(ID, 'не тот', NOW)),
    );
    expect(results.filter(r => r.status === 'checked')).toHaveLength(PASSWORD_CHECK_MAX_FAILURES);
    expect(results.filter(r => r.status === 'locked')).toHaveLength(5);
    expect(h.load).toHaveBeenCalledTimes(PASSWORD_CHECK_MAX_FAILURES);
  });

  it('счётчик — на учётку: блокировка одной не мешает другой', async () => {
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES; i += 1) await verifyPortalPassword(ID, 'не тот', NOW);
    const other = '00000000-0000-4000-8000-0000000000b2';
    h.load.mockResolvedValue({ account: { id: other, login_allowed: true }, passwordHash: HASH });
    expect(await verifyPortalPassword(other, PASSWORD, NOW)).toMatchObject({ valid: true });
  });

  it('счётчик ограничен по размеру: 10 000 учёток не растят память без предела', async () => {
    h.load.mockResolvedValue(null);
    const compare = vi.spyOn(bcrypt, 'compare').mockResolvedValue(false as never);
    for (let i = 0; i < 10_050; i += 1) {
      await verifyPortalPassword(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'x', NOW);
    }
    compare.mockRestore();
    // Самые старые вытеснены: первая учётка снова начинает счёт с нуля и не заблокирована.
    for (let i = 0; i < PASSWORD_CHECK_MAX_FAILURES - 1; i += 1) {
      await verifyPortalPassword('00000000-0000-4000-8000-000000000000', 'x', NOW);
    }
    expect(await verifyPortalPassword('00000000-0000-4000-8000-000000000000', 'x', NOW)).toMatchObject({ status: 'checked' });
  }, 30_000);
});
