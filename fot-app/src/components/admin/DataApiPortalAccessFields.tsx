import type { FC } from 'react';
import { ClearableInput } from '../ui/ClearableInput';
import styles from './DataApiPortalAccessFields.module.css';

interface IDataApiPortalAccessFieldsProps {
  allowPortal: boolean;
  onAllowPortalChange: (value: boolean) => void;
  allowPasswordVerify: boolean;
  onAllowPasswordVerifyChange: (value: boolean) => void;
  ipsText: string;
  onIpsTextChange: (value: string) => void;
  /** Ключ с правами на учётки сейчас или после сохранения — без кода 2FA сервер изменение не примет. */
  needsTotp: boolean;
  totpCode: string;
  onTotpCodeChange: (value: string) => void;
}

/**
 * Права ключа на учётки портала — «Учётки портала (auth)» (410) и «Проверка пароля для единого входа» (412), разрешённые
 * IP и код 2FA. Права — только вместе с адресами; ставит и меняет такой ключ только админ с охватом всей организации и
 * включённой 2FA.
 */
export const DataApiPortalAccessFields: FC<IDataApiPortalAccessFieldsProps> = ({
  allowPortal,
  onAllowPortalChange,
  allowPasswordVerify,
  onAllowPasswordVerifyChange,
  ipsText,
  onIpsTextChange,
  needsTotp,
  totpCode,
  onTotpCodeChange,
}) => (
  <div className={styles.block}>
    <label className={styles.checkRow}>
      <input
        type="checkbox"
        className={styles.check}
        checked={allowPortal}
        onChange={e => onAllowPortalChange(e.target.checked)}
      />
      <span>
        Учётки портала для auth (GET /portal-accounts)
        <span className={styles.hint}>
          Почта, ФИО, роль, отдел и состояние входа всех учёток — без паролей. Только вместе с разрешёнными IP;
          ставит администратор с охватом всей организации и кодом 2FA.
        </span>
      </span>
    </label>

    <label className={styles.checkRow}>
      <input
        type="checkbox"
        className={styles.check}
        checked={allowPasswordVerify}
        onChange={e => onAllowPasswordVerifyChange(e.target.checked)}
      />
      <span>
        Проверка пароля для единого входа (POST /portal-accounts/verify-password)
        <span className={styles.hint}>
          Keycloak спрашивает ФОТ, верен ли пароль сотрудника: ответ только «да/нет», хэш не уходит. Только вместе с
          разрешёнными IP; ставит администратор с охватом всей организации и кодом 2FA.
        </span>
      </span>
    </label>

    <div className={styles.field}>
      <span className={styles.label}>Разрешённые IP</span>
      <ClearableInput
        value={ipsText}
        onValueChange={onIpsTextChange}
        clearLabel="Очистить разрешённые IP"
        placeholder="Например, 213.171.26.249"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
      />
      <span className={styles.hint}>
        Через запятую. Пусто — ключ принимается с любого адреса. Действует в обоих API: /api/public/v1 и /external/v1.
      </span>
    </div>

    {needsTotp && (
      <div className={styles.field}>
        <span className={styles.label}>Код 2FA</span>
        <ClearableInput
          value={totpCode}
          onValueChange={value => onTotpCodeChange(value.replace(/\D/g, '').slice(0, 6))}
          clearLabel="Очистить код 2FA"
          placeholder="6 цифр из приложения"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
        />
        <span className={styles.hint}>
          Нужен для любого изменения ключа с правами на учётки. 2FA выдаётся в «Пользователи» → «Выдать 2FA».
        </span>
      </div>
    )}
  </div>
);
