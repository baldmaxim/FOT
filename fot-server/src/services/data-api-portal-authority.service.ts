/**
 * Полномочия на ключ data-API с доступом к учёткам портала (миграция 410, allow_portal_accounts_read).
 *
 * Такой ключ читает весь справочник учёток, поэтому ставить право и менять что-либо у ключа с правом (адреса, срок,
 * лимит, таблицы, удаление) может только админ с охватом «вся организация» и только с кодом 2FA. Охват — строго
 * (isStrictOrgWide: сбой чтения ограничения — «нет»), а не resolveCompanyScope, который при сбое отдаёт 'all'.
 * Код 2FA проверяется здесь по своему секрету профиля, независимо от LOGIN_2FA_ENABLED / CRITICAL_2FA_ENABLED: флаг
 * two_factor_verified в токене при выключенной проверке входа ставится без второго фактора.
 * «Отозвать» ключ может любой редактор «API-доступа» — отзыв только сужает доступ.
 */
import { queryOne } from '../config/postgres.js';
import { isStrictOrgWide } from './presence-view-access.service.js';
import { totpService } from './totp.service.js';

export const PORTAL_KEY_ADMIN_ONLY = 'PORTAL_KEY_ADMIN_ONLY';
export const TWO_FACTOR_SETUP_REQUIRED = 'TWO_FACTOR_SETUP_REQUIRED';
export const TWO_FACTOR_REQUIRED = 'TWO_FACTOR_REQUIRED';
export const TWO_FACTOR_INVALID = 'TWO_FACTOR_INVALID';

/** Ошибка изменения ключа с HTTP-статусом и кодом для ответа контроллера. */
export class DataApiKeyChangeError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'DataApiKeyChangeError';
  }
}

export interface IPortalKeyActor {
  userId: string;
  isAdmin: boolean;
  roleCode: string;
}

const TOTP_CODE_RE = /^\d{6}$/;

/** throws DataApiKeyChangeError (403), если менять ключ с учётками портала нельзя. */
export async function assertPortalKeyAuthority(actor: IPortalKeyActor, totpCode: string | null | undefined): Promise<void> {
  const adminOnly = new DataApiKeyChangeError(
    403,
    PORTAL_KEY_ADMIN_ONLY,
    'Ключ с доступом к учёткам портала меняет только администратор с охватом всей организации',
  );
  if (actor.isAdmin !== true) throw adminOnly;
  const orgWide = await isStrictOrgWide({
    userId: actor.userId,
    isAdmin: true,
    roleCode: actor.roleCode,
    allDepartmentsScope: false,
  });
  if (!orgWide) throw adminOnly;

  const profile = await queryOne<{ two_factor_enabled: boolean | null; totp_secret: string | null }>(
    'SELECT two_factor_enabled, totp_secret FROM user_profiles WHERE id = $1::uuid',
    [actor.userId],
  );
  if (profile?.two_factor_enabled !== true || !profile.totp_secret) {
    throw new DataApiKeyChangeError(
      403,
      TWO_FACTOR_SETUP_REQUIRED,
      'Включите 2FA в Личном кабинете: без неё ключ с доступом к учёткам портала не меняется',
    );
  }
  const code = typeof totpCode === 'string' ? totpCode.trim() : '';
  if (!code) {
    throw new DataApiKeyChangeError(403, TWO_FACTOR_REQUIRED, 'Введите код 2FA из приложения-аутентификатора');
  }
  if (!TOTP_CODE_RE.test(code) || !totpService.verifyToken(profile.totp_secret, code)) {
    throw new DataApiKeyChangeError(403, TWO_FACTOR_INVALID, 'Неверный код 2FA');
  }
}
