/**
 * Проверка пароля учётки портала для единого входа (Keycloak), этап 2 — миграция 412, решения 11.12.2026.
 *
 * Keycloak при входе сотрудника спрашивает ФОТ «верен ли пароль этой учётки»; хэш из ФОТ не уходит. Ответ «да» — только
 * если пароль верен (bcrypt, как вход в ФОТ — local-auth.service.ts) И учётке разрешён вход по тому же правилу, что
 * выдача этапа 1 (mapPortalAccountRow: профиль, роль, одобрение, не отключена, нет бана, не уволен и не неактивен).
 * 2FA ФОТ здесь не участвует: вторую ступень единого входа, если нужна, включает auth в самом Keycloak.
 *
 * Перебор: не больше MAX_FAILURES неверных попыток на учётку за окно; попытка засчитывается ДО сравнения пароля (иначе
 * параллельные запросы проскочат лимит), при сбое ФОТ возвращается, верный пароль обнуляет счётчик. Счётчик в памяти — бэкенд работает одним
 * процессом pm2 (ecosystem.config.cjs, fork). Нет учётки или нет пароля — холостое сравнение: время ответа то же.
 *
 * Пароль никуда не пишется: ни в журнал, ни в лог, ни в ошибку.
 */
import bcrypt from 'bcryptjs';
import { execute } from '../config/postgres.js';
import { loadPortalAccountForPasswordCheck } from './portal-accounts-api.service.js';

export const PASSWORD_CHECK_MAX_FAILURES = 10;
/** Как loginSchema входа ФОТ (auth.controller.ts): короче пароль вход ФОТ не принимает. */
export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_CHECK_WINDOW_MS = 15 * 60 * 1000;
/** Сколько учёток держим в счётчике; сверх — сначала выбрасываются истёкшие, затем самые старые. */
const MAX_TRACKED_ACCOUNTS = 10_000;
const BCRYPT_HASH_RE = /^\$2[aby]\$/;

export type PasswordCheckReason = 'wrong_password' | 'not_found' | 'no_password' | 'login_not_allowed';

export type PasswordCheckResult =
  | { status: 'checked'; valid: boolean; reason: PasswordCheckReason | null; accountExists: boolean }
  | { status: 'locked'; retryAfterSec: number };

interface IAttempts {
  count: number;
  resetAt: number;
}

const attempts = new Map<string, IAttempts>();

function trimAttempts(now: number): void {
  if (attempts.size < MAX_TRACKED_ACCOUNTS) return;
  for (const [id, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(id);
  }
  while (attempts.size >= MAX_TRACKED_ACCOUNTS) {
    const oldest = attempts.keys().next();
    if (oldest.done) break;
    attempts.delete(oldest.value);
  }
}

/** Засчитать попытку до сравнения пароля; null — можно проверять, число — учётка заблокирована на столько секунд. */
function reserveAttempt(id: string, now: number): number | null {
  const current = attempts.get(id);
  if (current && current.resetAt > now) {
    if (current.count >= PASSWORD_CHECK_MAX_FAILURES) return Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    current.count += 1;
    return null;
  }
  trimAttempts(now);
  attempts.set(id, { count: 1, resetAt: now + PASSWORD_CHECK_WINDOW_MS });
  return null;
}

/** Сбой ФОТ (БД, bcrypt) — не попытка подбора: резерв возвращается, иначе повторы на 5xx заблокируют учётку. */
function releaseAttempt(id: string, now: number): void {
  const current = attempts.get(id);
  if (current && current.resetAt > now && current.count > 0) current.count -= 1;
}

let dummyHashPromise: Promise<string> | null = null;
/** Хэш для холостого сравнения: создаётся один раз, при первой проверке. */
const dummyHash = (): Promise<string> => {
  dummyHashPromise ??= bcrypt.hash(`fot-portal-dummy-${Date.now()}`, 10);
  return dummyHashPromise;
};

/** id — uuid учётки ФОТ в нижнем регистре (проверен контроллером). */
export async function verifyPortalPassword(id: string, password: string, now: number = Date.now()): Promise<PasswordCheckResult> {
  const lockedFor = reserveAttempt(id, now);
  if (lockedFor !== null) return { status: 'locked', retryAfterSec: lockedFor };

  try {
    return await checkPassword(id, password);
  } catch (err) {
    releaseAttempt(id, now);
    throw err;
  }
}

async function checkPassword(id: string, password: string): Promise<PasswordCheckResult> {
  const credentials = await loadPortalAccountForPasswordCheck(id);
  const hash = credentials?.passwordHash ?? null;
  // Короткий пароль вход ФОТ отклоняет до проверки — здесь тоже «нет», с тем же временем ответа.
  if (password.length < PASSWORD_MIN_LENGTH && credentials && hash && BCRYPT_HASH_RE.test(hash)) {
    await bcrypt.compare(password, await dummyHash());
    return { status: 'checked', valid: false, reason: 'wrong_password', accountExists: true };
  }
  if (!credentials || !hash || !BCRYPT_HASH_RE.test(hash)) {
    await bcrypt.compare(password, await dummyHash());
    return {
      status: 'checked',
      valid: false,
      reason: credentials ? 'no_password' : 'not_found',
      accountExists: credentials !== null,
    };
  }

  if (!(await bcrypt.compare(password, hash))) {
    return { status: 'checked', valid: false, reason: 'wrong_password', accountExists: true };
  }

  // Пароль верен — счётчик перебора больше не нужен, даже если вход учётке закрыт.
  attempts.delete(id);
  if (!credentials.account.login_allowed) {
    return { status: 'checked', valid: false, reason: 'login_not_allowed', accountExists: true };
  }

  // Как verifyPassword входа ФОТ: время последнего входа — best-effort, ошибка вход не срывает.
  try {
    await execute('UPDATE app_auth.users SET last_sign_in_at = now() WHERE id = $1', [id]);
  } catch {
    // ignore
  }
  return { status: 'checked', valid: true, reason: null, accountExists: true };
}

/** Только для тестов: сбросить счётчики попыток. */
export function resetPasswordCheckAttemptsForTests(): void {
  attempts.clear();
  dummyHashPromise = null;
}
