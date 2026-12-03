import { useId, type FC, type KeyboardEvent } from 'react';

import type { IPayslipVisibleMonth } from '../../services/payrollPayslipsService';
import type { OrgDepartmentNode } from '../../types/organization';
import { DepartmentTreeSelect } from '../staff/DepartmentTreeSelect';
import { MonthSelect } from '../ui/MonthSelect';
import { PayslipsToolbarField } from './PayslipsToolbarField';
import { PayslipsVisibleMonth } from './PayslipsVisibleMonth';
import styles from './PayslipsModal.module.css';

interface IPayslipsToolbarProps {
  /** Расчётный месяц окна; null — месяц ЛК ещё грузится. */
  month: string | null;
  monthOptions: string[];
  onMonthChange: (month: string) => void;
  /** «В личном кабинете»: undefined — ещё грузится. */
  visibleState: IPayslipVisibleMonth | undefined;
  currentMonth: string;
  /** Начало выбора «В личном кабинете», если месяцев 1С нет. */
  fallbackFrom: string;
  /** Месяц ЛК сохранён — окно переходит на него. */
  onVisibleChanged: (month: string) => void;
  /** Дерево отделов, как фильтр «Расчётов». */
  departments: OrgDepartmentNode[];
  departmentsLoading: boolean;
  departmentsError: boolean;
  onDepartmentsRetry: () => void;
  /** Выбранный отдел; '' — все. */
  departmentId: string;
  onDepartmentChange: (departmentId: string) => void;
  /** «Всем сотрудникам»: undefined — состав ещё грузится. */
  accessAll: boolean | undefined;
  /** Правка «Расчётов». */
  canEdit: boolean;
  /** Идёт «Всем сотрудникам» или доступ отделу. */
  busy: boolean;
  /** Клик по «Всем сотрудникам»: окно подтверждения. */
  onRequestAll: (enabled: boolean) => void;
}

// Esc в поле отдела закрывает только его список (DepartmentTreeSelect гасит действие по умолчанию), не окно.
const keepEscapeInField = (event: KeyboardEvent<HTMLDivElement>) => {
  if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation();
};

/**
 * Строка над «Расчётными листами» справа от поиска: «Расчётный месяц», «В личном кабинете», «Подразделение» (фильтр
 * таблицы деревом, как на «Расчётах»; выбранный отдел — с бригадами) и «Доступ в ЛК: ☐ Всем сотрудникам». Подписи —
 * на рамке полей, строка не выше поиска; на телефоне поля переносятся.
 */
export const PayslipsToolbar: FC<IPayslipsToolbarProps> = ({
  month, monthOptions, onMonthChange, visibleState, currentMonth, fallbackFrom, onVisibleChanged,
  departments, departmentsLoading, departmentsError, onDepartmentsRetry, departmentId, onDepartmentChange,
  accessAll, canEdit, busy, onRequestAll,
}) => {
  const monthLabelId = useId();
  const departmentLabelId = useId();
  const accessLabelId = useId();
  return (
    <div className={styles.aside}>
      <PayslipsToolbarField label="Расчётный месяц" labelId={monthLabelId} className={styles.fieldMonth}>
        <MonthSelect
          value={month ?? ''}
          options={monthOptions}
          onChange={onMonthChange}
          disabled={month === null}
          labelledBy={monthLabelId}
          className={styles.monthSelect}
        />
      </PayslipsToolbarField>
      <PayslipsVisibleMonth
        state={visibleState}
        canEdit={canEdit}
        currentMonth={currentMonth}
        fallbackFrom={fallbackFrom}
        onChanged={onVisibleChanged}
      />
      <PayslipsToolbarField label="Подразделение" labelId={departmentLabelId} className={styles.fieldDepartment}>
        <div className={styles.departmentSelect} role="group" aria-labelledby={departmentLabelId} onKeyDown={keepEscapeInField}>
          <DepartmentTreeSelect
            departments={departments}
            value={departmentId}
            onChange={onDepartmentChange}
            isLoading={departmentsLoading}
            isError={departmentsError}
            onRetry={onDepartmentsRetry}
            emptyLabel="Все отделы"
          />
        </div>
      </PayslipsToolbarField>
      {accessAll !== undefined && (
        <PayslipsToolbarField label="Доступ в ЛК" labelId={accessLabelId} className={styles.fieldAccess}>
          <label className={styles.accessAllBox}>
            <input
              type="checkbox"
              checked={accessAll}
              disabled={!canEdit || busy}
              onChange={event => onRequestAll(event.target.checked)}
              aria-describedby={accessLabelId}
            />
            <span>Всем сотрудникам</span>
          </label>
        </PayslipsToolbarField>
      )}
    </div>
  );
};
