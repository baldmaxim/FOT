import { useId, useMemo, useState, type FC } from 'react';

import { ApiError } from '../../../api/client';
import {
  payrollRegistryService,
  type IPayrollRegistryCandidate,
  type ISalaryByDays,
} from '../../../services/payrollRegistryService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  parseSalaryByDaysForm,
  salaryByDaysMonthOptions,
  type SalaryByDaysFormField,
} from '../../../utils/payrollRegistries';
import { EmployeeSearchField } from '../../ui/EmployeeSearchField';
import { MonthSelect } from '../../ui/MonthSelect';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';

interface ISalaryByDaysFormProps {
  /** Передано — ✎ этого периода (сотрудник не меняется); нет — «Добавить сотрудника». */
  row?: ISalaryByDays;
  /** «С» при добавлении (YYYY-MM). При ✎ — месяц строки. */
  defaultMonthFrom: string;
  onClose: () => void;
  onSaved: () => void;
}

const isNotEditable = (candidate: IPayrollRegistryCandidate): boolean => !candidate.can_edit;

/**
 * «Добавить сотрудника» / ✎ в «Расчётах по дням»: сотрудник и месяцы «с — по» («Бессрочно» — без конца). Весь месяц
 * считается по дням, поэтому выбираются месяцы, а не даты. Отказ сервера (другой период в эти месяцы) — его текстом.
 */
export const SalaryByDaysForm: FC<ISalaryByDaysFormProps> = ({ row, defaultMonthFrom, onClose, onSaved }) => {
  const errorId = useId();
  const fromLabelId = useId();
  const toLabelId = useId();
  const isEdit = row !== undefined;
  const [employee, setEmployee] = useState<IPayrollRegistryCandidate | null>(null);
  const [monthFrom, setMonthFrom] = useState(row ? row.date_from.slice(0, 7) : defaultMonthFrom);
  const [monthTo, setMonthTo] = useState(row?.date_to ? row.date_to.slice(0, 7) : '');
  const [error, setError] = useState<{ field: SalaryByDaysFormField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const options = useMemo(
    () => salaryByDaysMonthOptions(moscowTodayIso().slice(0, 7), [monthFrom, monthTo].filter(Boolean)),
    [monthFrom, monthTo],
  );
  const describedBy = error ? errorId : undefined;

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseSalaryByDaysForm({ selected: isEdit || employee !== null, monthFrom, monthTo });
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (isEdit) await payrollRegistryService.updateSalaryByDays(row.id, parsed.payload);
      else await payrollRegistryService.addSalaryByDays(employee!.id, parsed.payload);
      onSaved();
      requestClose();
    } catch (err) {
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title={isEdit ? 'Расчёты по дням' : 'Добавить сотрудника'}
      onClose={onClose}
      onSubmit={requestClose => { void handleSubmit(requestClose); }}
      saving={saving}
      error={error?.message ?? null}
      errorId={errorId}
      raised
    >
      <div className={styles.field}>
        <span className={styles.label}>Сотрудник</span>
        {isEdit ? (
          <div className={styles.fixed}>
            <span>
              {row.full_name}
              {row.department && <span className={styles.muted}> — {row.department}</span>}
            </span>
          </div>
        ) : (
          <EmployeeSearchField
            value={employee}
            onChange={value => { setEmployee(value); setError(null); }}
            search={payrollRegistryService.searchEmployees}
            isDisabled={isNotEditable}
            disabled={saving}
            invalid={error?.field === 'employee'}
          />
        )}
      </div>

      <div className={styles.dates}>
        <div className={styles.field}>
          <span id={fromLabelId} className={styles.label}>По дням с</span>
          <MonthSelect
            value={monthFrom}
            options={options}
            onChange={value => { setMonthFrom(value); setError(null); }}
            disabled={saving}
            invalid={error?.field === 'month_from'}
            labelledBy={fromLabelId}
            describedBy={describedBy}
            className={styles.select}
          />
        </div>
        <div className={styles.field}>
          <span id={toLabelId} className={styles.label}>По</span>
          <MonthSelect
            value={monthTo}
            options={options}
            onChange={value => { setMonthTo(value); setError(null); }}
            emptyLabel="Бессрочно"
            disabled={saving}
            invalid={error?.field === 'month_to'}
            labelledBy={toLabelId}
            describedBy={describedBy}
            className={styles.select}
          />
        </div>
      </div>

      <p className={styles.hint}>
        Выбранные месяцы считаются по дням целиком: оклад × дни табеля / норма дней, переработка в будни — от нормы
        производственного календаря.
      </p>
    </RegistryFormModal>
  );
};
