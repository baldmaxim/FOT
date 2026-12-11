import type { FC } from 'react';
import { ClearableInput } from '../ui/ClearableInput';
import styles from './DataApiPortalAccessFields.module.css';

interface IDataApiPortalAccessFieldsProps {
  allowPortal: boolean;
  onAllowPortalChange: (value: boolean) => void;
  ipsText: string;
  onIpsTextChange: (value: string) => void;
  /** Ключ с доступом к учёткам сейчас или после сохранения — без кода 2FA сервер изменение не примет. */
  needsTotp: boolean;
  totpCode: string;
  onTotpCodeChange: (value: string) => void;
}

/**
 * Право ключа «Учётки портала (auth)», разрешённые IP и код 2FA (миграция 410). Учётки — только вместе с адресами;
 * ставит и меняет такой ключ только админ с охватом всей организации и включённой 2FA.
 */
export const DataApiPortalAccessFields: FC<IDataApiPortalAccessFieldsProps> = ({
  allowPortal,
  onAllowPortalChange,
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
          Нужен для любого изменения ключа с доступом к учёткам. 2FA включается в «Личном кабинете».
        </span>
      </div>
    )}
  </div>
);
