import type { FC, ReactNode } from 'react';
import { ClearableInput } from '../../ui/ClearableInput';
import { formatMoney } from '../../../utils/formatMoney';
import { parseMoneyInput } from '../../../utils/moneyInput';
import ui from './onboarding.module.css';
import styles from './OnboardingFormFields.module.css';

/** Пункт бланка: номер, заголовок, содержимое. Незаполненный при отправке — подсвечен. */
export const FormItem: FC<{ n: number; title: string; note?: string; missing?: boolean; children: ReactNode }> = ({
  n,
  title,
  note,
  missing = false,
  children,
}) => (
  <section className={`${styles.item} ${missing ? styles.itemMissing : ''}`} aria-label={`${n}. ${title}`}>
    <span className={styles.itemNum} aria-hidden="true">{n}</span>
    <div className={styles.itemBody}>
      <h4 className={styles.itemTitle}>
        {title}
        {note && <span className={styles.itemNote}> {note}</span>}
      </h4>
      {children}
    </div>
  </section>
);

/** Значение в режиме чтения; пустое — прочерк. */
export const ReadValue: FC<{ value: ReactNode; muted?: boolean }> = ({ value, muted = false }) => (
  <div className={`${styles.readValue} ${muted || value == null || value === '' ? styles.readMuted : ''}`}>
    {value == null || value === '' ? '—' : value}
  </div>
);

interface IChoiceOption<T extends string> {
  value: T;
  label: string;
}

interface IChoiceGroupProps<T extends string> {
  name: string;
  options: ReadonlyArray<IChoiceOption<T>>;
  value: T | null | undefined;
  onChange: (value: T) => void;
  editable: boolean;
  /** Колонка (график — длинные подписи) или ряд чипов. */
  layout?: 'row' | 'column';
}

/** Один вариант из нескольких, как в бланке. Чтение — выбранный вариант текстом. */
export const ChoiceGroup = <T extends string>({ name, options, value, onChange, editable, layout = 'row' }: IChoiceGroupProps<T>) => {
  if (!editable) return <ReadValue value={options.find(option => option.value === value)?.label ?? null} />;
  return (
    <div className={`${styles.choices} ${layout === 'column' ? styles.choicesColumn : ''}`} role="radiogroup">
      {options.map(option => (
        <label key={option.value} className={`${styles.choice} ${value === option.value ? styles.choiceActive : ''}`}>
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className={styles.choiceInput}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
};

interface ITextFieldProps {
  label?: string;
  value: string | null | undefined;
  onChange: (value: string) => void;
  editable: boolean;
  clearLabel: string;
  placeholder?: string;
  maxLength: number;
}

/** Однострочный текст: правка — поле с крестиком «Очистить», чтение — значение. */
export const TextField: FC<ITextFieldProps> = ({ label, value, onChange, editable, clearLabel, placeholder, maxLength }) => {
  const body = editable ? (
    <ClearableInput
      value={value ?? ''}
      onValueChange={onChange}
      clearLabel={clearLabel}
      placeholder={placeholder}
      maxLength={maxLength}
      aria-label={label ?? clearLabel.replace(/^Очистить /, '')}
    />
  ) : <ReadValue value={value} />;
  if (!label) return body;
  return (
    <div className={ui.field}>
      <span className={ui.label}>{label}</span>
      {body}
    </div>
  );
};

interface IMoneyFieldProps {
  label: string;
  /** Текст поля (маска «150 000,50»). */
  inputValue: string;
  /** Сохранённое значение NUMERIC-строкой — для чтения. */
  savedValue: string | null;
  onChange: (value: string) => void;
  editable: boolean;
  hidden: boolean;
}

/** Сумма «на руки»: ввод строкой (до 2 знаков после запятой), показ «150 000,00 ₽». */
export const MoneyField: FC<IMoneyFieldProps> = ({ label, inputValue, savedValue, onChange, editable, hidden }) => {
  const preview = editable && inputValue ? formatMoney(parseMoneyInput(inputValue)) : null;
  return (
    <div className={ui.field}>
      <span className={ui.label}>{label}</span>
      {hidden ? (
        <ReadValue value="Скрыто" muted />
      ) : editable ? (
        <>
          <ClearableInput
            value={inputValue}
            onValueChange={onChange}
            clearLabel={`Очистить: ${label.toLowerCase()}`}
            inputMode="decimal"
            placeholder="0,00"
            autoComplete="off"
            aria-label={label}
          />
          {preview && <span className={ui.hint}>{preview}</span>}
        </>
      ) : (
        <ReadValue value={savedValue == null ? null : formatMoney(savedValue)} />
      )}
    </div>
  );
};

interface ICheckFieldProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export const CheckField: FC<ICheckFieldProps> = ({ label, checked, onChange }) => (
  <label className={`${styles.check} ${checked ? styles.checkActive : ''}`}>
    <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
    <span>{label}</span>
  </label>
);
