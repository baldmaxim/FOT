/**
 * Право ключа «Учётки портала (auth)» и разрешённые IP (миграция 410) — разбор поля формы и правило «нужен ли код 2FA».
 * Проверку адресов и полномочий делает сервер; здесь — только то, что нужно форме до отправки.
 */

const TOTP_CODE_RE = /^\d{6}$/;

/** «1.2.3.4, 5.6.7.8» / по строке / через пробел → список без пустых и повторов. */
export const parseIpsText = (text: string): string[] => {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    const ip = part.trim();
    if (ip) seen.add(ip);
  }
  return [...seen];
};

export const formatIps = (ips: readonly string[] | null | undefined): string => (ips ?? []).join(', ');

/** Совпадают ли списки адресов без учёта порядка. */
export const sameIps = (a: readonly string[], b: readonly string[] | null | undefined): boolean => {
  const left = [...a].sort();
  const right = [...(b ?? [])].sort();
  return left.length === right.length && left.every((ip, i) => ip === right[i]);
};

/** Ключ с правом сейчас или после сохранения меняется только с кодом 2FA. */
export const isPortalTotpRequired = (currentAllow: boolean, nextAllow: boolean): boolean => currentAllow || nextAllow;

export const isTotpCodeValid = (code: string): boolean => TOTP_CODE_RE.test(code.trim());
