import type { FC } from 'react';

import type { IDistributionBrigade, IDistributionObject } from '../../../services/deductionDistributionService';
import { formatDays } from '../../../utils/deductionDistribution';
import { formatMonthLabel } from '../../../utils/formatMoney';
import { cx } from '../../../utils/motion';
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
  /** Объекты бригад за месяц из превью; превью ещё нет — null. */
  objects: readonly IDistributionObject[] | null;
  /** Объект расчёта (из превью); objectName — его название, если дней на нём уже нет (правка документа). */
  objectId: string | null;
  objectName: string | null;
  onObjectChange: (id: string) => void;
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

const objectLabel = (object: Pick<IDistributionObject, 'name' | 'days'>): string => `${object.name} — ${formatDays(object.days)} дн.`;

/**
 * Левая колонка окна «Питание на участок»: начальник участка → его бригады галочками (снять или добавить бригаду
 * охвата), объект (делятся дни только на нём), месяц табеля (= месяц удержания) и сумма на участок.
 */
export const DistributionSiteFields: FC<IDistributionSiteFieldsProps> = ({
  supervisors, supervisorId, onSupervisorChange, brigades, onToggleBrigade, addable, onAddBrigade,
  objects, objectId, objectName, onObjectChange,
  month, monthOptions, onMonthChange, amount, onAmountChange, amountError, sitesLoading, disabled, describedBy,
}) => {
  const lostObject = objectId !== null && objects !== null && !objects.some(object => object.object_id === objectId);

  return (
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

      {brigades.some(brigade => brigade.checked) && (
        <label className={formStyles.field}>
          <span className={formStyles.label}>Объект</span>
          {objects !== null && objects.length === 0 ? (
            <p className={formStyles.hint}>У бригад нет дней на объектах за месяц</p>
          ) : (
            <select
              className={formStyles.select}
              value={objects === null ? '' : objectId ?? ''}
              onChange={event => { if (event.target.value) onObjectChange(event.target.value); }}
              disabled={disabled || objects === null}
            >
              {objects === null && <option value="">Загружаем…</option>}
              {lostObject && <option value={objectId}>{objectLabel({ name: objectName ?? 'Объект', days: 0 })}</option>}
              {objects?.map(object => <option key={object.object_id} value={object.object_id}>{objectLabel(object)}</option>)}
            </select>
          )}
        </label>
      )}

      <div className={cx(formStyles.dates, styles.monthAmount)}>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Месяц</span>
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
            <span className={cx(formStyles.fixed, styles.monthFixed)}>{formatMonthLabel(month)}</span>
          )}
        </label>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Сумма на участок, ₽</span>
          <ClearableInput
            value={amount}
            onValueChange={onAmountChange}
            inputMode="decimal"
            autoComplete="off"
            disabled={disabled}
            aria-invalid={amountError ? true : undefined}
            aria-describedby={describedBy}
            clearLabel="Очистить сумму на участок"
          />
        </label>
      </div>
      {amountError && <p className={formStyles.error}>{amountError}</p>}
    </>
  );
};
