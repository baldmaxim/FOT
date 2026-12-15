import { useId, useMemo, useState, type FC } from 'react';

import { ApiError } from '../../../api/client';
import { payrollRegistryService, type IPayrollRegistryCandidate } from '../../../services/payrollRegistryService';
import { payrollRemainderBlocksService, type IRemainderBlock } from '../../../services/payrollRemainderBlocksService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import {
  parseRemainderBlockForm,
  REMAINDER_BLOCK_COMMENT_MAX,
  remainderBlockMonthOptions,
  type RemainderBlockFormField,
} from '../../../utils/payrollRemainderBlocks';
import { ClearableInput } from '../../ui/ClearableInput';
import { EmployeeSearchField } from '../../ui/EmployeeSearchField';
import { MonthSelect } from '../../ui/MonthSelect';
import { RegistryFormModal } from '../../ui/registry/RegistryFormModal';
import styles from '../../ui/registry/RegistryFormModal.module.css';

interface IRemainderBlockFormProps {
  /** Передано — ✎ этого блока (сотрудник не меняется); нет — «Добавить сотрудника». */
  row?: IRemainderBlock;
  /** «С» при добавлении (YYYY-MM). */
  defaultMonthFrom: string;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * «Добавить сотрудника» / ✎ в «Блокировке премии»: сотрудник, месяцы «с — по» («Бессрочно» — пока не снимут) и
 * причина. Отказ сервера (другой блок в эти месяцы) — его текстом.
 */
export const RemainderBlockForm: FC<IRemainderBlockFormProps> = ({ row, defaultMonthFrom, onClose, onSaved }) => {
  const errorId = useId();
  const fromLabelId = useId();
  const toLabelId = useId();
  const isEdit = row !== undefined;
  const [employee, setEmployee] = useState<IPayrollRegistryCandidate | null>(null);
  const [monthFrom, setMonthFrom] = useState(row ? row.date_from.slice(0, 7) : defaultMonthFrom);
  const [monthTo, setMonthTo] = useState(row?.date_to ? row.date_to.slice(0, 7) : '');
  const [comment, setComment] = useState(row?.comment ?? '');
  const [error, setError] = useState<{ field: RemainderBlockFormField | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const options = useMemo(
    () => remainderBlockMonthOptions(moscowTodayIso().slice(0, 7), [monthFrom, monthTo].filter(Boolean)),
    [monthFrom, monthTo],
  );
  const describedBy = error ? errorId : undefined;

  const handleSubmit = async (requestClose: () => void) => {
    const parsed = parseRemainderBlockForm({ selected: isEdit || employee !== null, monthFrom, monthTo, comment });
    if (!parsed.ok) {
      setError({ field: parsed.field, message: parsed.message });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (isEdit) await payrollRemainderBlocksService.update(row.id, parsed.payload);
      else await payrollRemainderBlocksService.add(employee!.id, parsed.payload);
      onSaved();
      requestClose();
    } catch (err) {
      setError({ field: null, message: err instanceof ApiError && err.message ? err.message : 'Не удалось сохранить' });
      setSaving(false);
    }
  };

  return (
    <RegistryFormModal
      title={isEdit ? 'Блокировка премии' : 'Добавить сотрудника'}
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
            disabled={saving}
            invalid={error?.field === 'employee'}
          />
        )}
      </div>

      <div className={styles.dates}>
        <div className={styles.field}>
          <span id={fromLabelId} className={styles.label}>Заблокировать с</span>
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

      <label className={styles.field}>
        <span className={styles.label}>Причина</span>
        <ClearableInput
          value={comment}
          onValueChange={value => { setComment(value); setError(null); }}
          maxLength={REMAINDER_BLOCK_COMMENT_MAX}
          autoComplete="off"
          disabled={saving}
          aria-invalid={error?.field === 'comment' || undefined}
          aria-describedby={describedBy}
          clearLabel="Очистить причину"
        />
      </label>

      <p className={styles.hint}>
        В эти месяцы 1С не получит «Остаток к выплате», даже если сотрудник отправлен «К выплате». Расчёт и суммы не
        меняются.
      </p>
    </RegistryFormModal>
  );
};
