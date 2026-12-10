import type { FC } from 'react';

import type { IDistributionBrigade } from '../../../services/deductionDistributionService';
import { formatMonthLabel } from '../../../utils/formatMoney';
import { ClearableInput } from '../../ui/ClearableInput';
import formStyles from '../../ui/registry/RegistryFormModal.module.css';
import styles from './DeductionDistribution.module.css';

export interface IDistributionSupervisorOption {
  id: number;
  name: string;
}

interface IDistributionSiteFieldsProps {
  supervisors: readonly IDistributionSupervisorOption[];
  supervisorId: number | null;
  onSupervisorChange: (id: number) => void;
  /** Галочки: бригады начальника и добавленные; checked — в расчёте. */
  brigades: ReadonlyArray<IDistributionBrigade & { checked: boolean }>;
  onToggleBrigade: (id: string) => void;
  /** Бригады охвата, которых ещё нет в списке, — «Добавить бригаду». */
  addable: readonly IDistributionBrigade[];
  onAddBrigade: (id: string) => void;
  month: string;
  /** Правка документа: месяц не меняется. */
  monthOptions: readonly string[] | null;
  onMonthChange: (month: string) => void;
  amount: string;
  onAmountChange: (value: string) => void;
  amountError: string | null;
  sitesLoading: boolean;
  disabled: boolean;
  describedBy?: string;
}

/**
 * Левая колонка окна «Питание на участок»: начальник участка → его бригады галочками (снять или добавить бригаду
 * охвата), месяц табеля (= месяц удержания) и сумма на участок.
 */
export const DistributionSiteFields: FC<IDistributionSiteFieldsProps> = ({
  supervisors, supervisorId, onSupervisorChange, brigades, onToggleBrigade, addable, onAddBrigade,
  month, monthOptions, onMonthChange, amount, onAmountChange, amountError, sitesLoading, disabled, describedBy,
}) => (
  <>
    <label className={formStyles.field}>
      <span className={formStyles.label}>Начальник участка</span>
      <select
        className={formStyles.select}
        value={supervisorId ?? ''}
        onChange={event => { if (event.target.value) onSupervisorChange(Number(event.target.value)); }}
        disabled={disabled || sitesLoading}
      >
        {supervisorId === null && <option value="">{sitesLoading ? 'Загружаем…' : 'Выберите начальника участка'}</option>}
        {supervisors.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
    </label>

    <fieldset className={styles.brigades} disabled={disabled}>
      <legend className={formStyles.label}>Бригады</legend>
      {brigades.length === 0 && <p className={formStyles.hint}>Выберите начальника участка — его бригады отметятся сами.</p>}
      {brigades.map(brigade => (
        <label key={brigade.id} className={formStyles.check}>
          <input type="checkbox" checked={brigade.checked} onChange={() => onToggleBrigade(brigade.id)} />
          <span>{brigade.name}</span>
        </label>
      ))}
      {addable.length > 0 && (
        <select
          className={formStyles.select}
          value=""
          onChange={event => { if (event.target.value) onAddBrigade(event.target.value); }}
          aria-label="Добавить бригаду"
        >
          <option value="">+ Добавить бригаду</option>
          {addable.map(brigade => <option key={brigade.id} value={brigade.id}>{brigade.name}</option>)}
        </select>
      )}
    </fieldset>

    <div className={formStyles.dates}>
      <label className={formStyles.field}>
        <span className={formStyles.label}>Месяц табеля и удержания</span>
        {monthOptions ? (
          <select
            className={formStyles.select}
            value={month}
            onChange={event => onMonthChange(event.target.value)}
            disabled={disabled}
          >
            {monthOptions.map(option => <option key={option} value={option}>{formatMonthLabel(option)}</option>)}
          </select>
        ) : (
          <span className={formStyles.fixed}>{formatMonthLabel(month)}</span>
        )}
      </label>
      <label className={formStyles.field}>
        <span className={formStyles.label}>Сумма на участок, ₽</span>
        <ClearableInput
          value={amount}
          onValueChange={onAmountChange}
          inputMode="decimal"
          autoComplete="off"
          placeholder="397 650,00"
          disabled={disabled}
          aria-invalid={amountError ? true : undefined}
          aria-describedby={describedBy}
          clearLabel="Очистить сумму на участок"
        />
      </label>
    </div>
    {amountError && <p className={formStyles.error}>{amountError}</p>}
    <p className={formStyles.hint}>
      Делится по отработанным дням табеля (как «Дни» в «Едином 1С»): сумма ÷ Σ дней × дни сотрудника. Начальник участка
      и сотрудники без дней не участвуют.
    </p>
  </>
);
