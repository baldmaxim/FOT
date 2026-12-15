import { useRef, useState, type FC, type KeyboardEvent } from 'react';

import { useToast } from '../../contexts/ToastContext';
import type { TimesheetEmployee } from '../../types';
import type { ITimesheetSalaryResponse, ITimesheetSalaryRow } from '../../types/timesheet';
import {
  findSalaryRow, formatKtu, formatSalaryAmount, isSalaryRowMuted, ktuHundredths, ktuRangeMessage, ktuRangeOf,
  parseKtuInput, salaryAmountTitle, salaryLineTitle, salaryOvertimeNote,
} from '../../utils/timesheetSalary';
import { ClearableInput } from '../ui/ClearableInput';

/** Вкладки «Зарплата по отделам / по объектам» в табеле: данные и правка КТУ бригады. */
export interface ITimesheetSalaryGridProps {
  data: ITimesheetSalaryResponse | undefined;
  /** Право вкладки на правку; «Выработку» и «Долю» дополнительно сужает access ответа (370). */
  canEdit: boolean;
  pendingKtuEmployeeId: number | null;
  /** КТУ числом (1.56); ошибку показывает хук, промис — до ответа сервера. */
  onKtuChange: (employeeId: number, ktu: number) => Promise<void>;
}

const amountTitle = (salary: ITimesheetSalaryGridProps, row: ITimesheetSalaryRow): string | undefined => (
  salary.data ? salaryAmountTitle(salary.data, row) : undefined
);

interface IKtuInputProps {
  salary: ITimesheetSalaryGridProps;
  row: ITimesheetSalaryRow;
  employeeName: string;
  /**
   * Доля вписана рублями (355): в поле — расчётный КТУ по ней ('1.59'; null — «—»), жирным акцентом. Новый КТУ снимает
   * вписанные доли сотрудника — доля снова по формуле.
   */
  fixedKtu?: { ktu: string | null };
  /** Подсказка: у сотрудника есть вписанные доли на объектах (КТУ месяца там не действует). */
  title?: string;
}

/**
 * КТУ бригады полем (414): «1,56» или «1.56», до сотых, в пределах access ответа. Черновик живёт, пока поле в фокусе;
 * Enter и уход из поля сохраняют, Escape — выйти без сохранения. Пустое и неизменённое не отправляются; неверное — тост
 * с пределами, в поле возвращается сохранённое.
 */
export const TimesheetSalaryKtuInput: FC<IKtuInputProps> = ({ salary, row, employeeName, fixedKtu, title }) => {
  const toast = useToast();
  const [draft, setDraft] = useState<string | null>(null);
  // Escape — blur приходит в том же обработчике, до перерисовки.
  const cancelRef = useRef(false);
  const value = row.ktu ?? '1.0';
  const fixedLabel = fixedKtu ? (fixedKtu.ktu ? formatKtu(fixedKtu.ktu) : '—') : null;
  const savedLabel = fixedLabel ?? formatKtu(value);
  if (!(salary.canEdit && row.can_edit)) {
    return <span className="ts-salary-ktu-text" title={title}>{savedLabel}</span>;
  }

  const commit = async (): Promise<void> => {
    const raw = draft ?? savedLabel;
    if (cancelRef.current || raw.trim() === '' || raw === savedLabel) {
      cancelRef.current = false;
      setDraft(null);
      return;
    }
    const range = ktuRangeOf(salary.data);
    const next = parseKtuInput(raw, range);
    if (next === null) {
      toast.error(ktuRangeMessage(range));
      setDraft(null);
      return;
    }
    // Тот же КТУ — запроса нет (с вписанной долей сравниваем с показанным расчётным: другой снимает доли).
    const shown = fixedKtu ? fixedKtu.ktu : value;
    if (shown !== null && next === ktuHundredths(shown)) {
      setDraft(null);
      return;
    }
    try {
      // Черновик держим до ответа: иначе поле на миг покажет прежний КТУ.
      await salary.onKtuChange(row.employee_id, next / 100);
    } catch {
      // Тост об ошибке показал хук; в поле вернётся сохранённое значение.
    } finally {
      setDraft(null);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') event.currentTarget.blur();
    if (event.key === 'Escape') {
      cancelRef.current = true;
      event.currentTarget.blur();
    }
  };

  return (
    <ClearableInput
      className={`ts-salary-ktu-input${fixedKtu ? ' ts-salary-ktu-input--fixed' : ''}`}
      title={title}
      value={draft ?? savedLabel}
      onValueChange={next => setDraft(next.replace(/[^\d.,]/g, '').slice(0, 5))}
      // Крестик у поля без фокуса сначала очищает, потом ставит фокус — очищенное не затираем.
      onFocus={event => {
        event.currentTarget.select();
        setDraft(current => current ?? savedLabel);
      }}
      onBlur={() => { void commit(); }}
      onKeyDown={handleKeyDown}
      onClick={event => event.stopPropagation()}
      inputMode="decimal"
      autoComplete="off"
      disabled={salary.pendingKtuEmployeeId === row.employee_id}
      aria-label={`КТУ: ${employeeName}`}
      clearLabel={`Очистить КТУ: ${employeeName}`}
    />
  );
};

interface ICellProps {
  salary: ITimesheetSalaryGridProps;
  employee: TimesheetEmployee;
}

export const TimesheetSalaryAmountCell: FC<ICellProps> = ({ salary, employee }) => {
  const row = findSalaryRow(salary.data, employee);
  const muted = isSalaryRowMuted(salary.data, row);
  return (
    <td
      className={`ts-col-salary${muted && row?.amount ? ' ts-salary-amount--stale' : ''}`}
      title={row ? amountTitle(salary, row) : undefined}
    >
      {formatSalaryAmount(row?.amount ?? null)}
    </td>
  );
};

type SalaryLineCode = 'contract' | 'overtime';

/** Сумма «Оклада» / «Переработки»; предварительная — приглушённо (подпись часов под ней — нет). */
const SalaryLineAmount: FC<{ amount: string | null; muted: boolean }> = ({ amount, muted }) => (
  muted && amount !== null
    ? <span className="ts-salary-amount--stale">{formatSalaryAmount(amount)}</span>
    : <>{formatSalaryAmount(amount)}</>
);

/** «Оклад» / «Переработка» отдела — строки расчёта «Суммы»; у «Переработки» под суммой — часы и выходы. */
export const TimesheetSalaryLineCell: FC<ICellProps & { code: SalaryLineCode }> = ({ salary, employee, code }) => {
  const { data } = salary;
  const row = findSalaryRow(data, employee);
  const line = row?.[code];
  const note = salaryOvertimeNote(line);
  return (
    <td className="ts-col-salary" title={row ? salaryLineTitle(row, line) : undefined}>
      <SalaryLineAmount amount={line?.amount ?? null} muted={isSalaryRowMuted(data, row)} />
      {note && <span className="ts-salary-line-note">{note}</span>}
    </td>
  );
};

/** Клетка «УУ» / «РБ» / «УД» вкладки «Зарплата»: сверху буква, под чертой — часы (правки «УУ» или по графику). */
export const TimesheetLetterFraction: FC<{ label: string; hours: number }> = ({ label, hours }) => (
  <span className="ts-day-fraction">
    <span>{label}</span>
    <span className="ts-day-fraction-hours">{hours}</span>
  </span>
);

/** Мобильная карточка отдела: «Оклад», «Переработка» и «Сумма» строкой под ФИО. */
export const TimesheetSalaryMobileRow: FC<ICellProps> = ({ salary, employee }) => {
  const { data } = salary;
  const row = findSalaryRow(data, employee);
  if (!data || !row) return null;
  const muted = isSalaryRowMuted(data, row);
  return (
    <div className="ts-salary-mobile-row">
      {([['contract', 'Оклад'], ['overtime', 'Переработка']] as const).map(([code, label]) => {
        const note = salaryOvertimeNote(row[code]);
        return (
          <span key={code} className="ts-salary-mobile-field" title={salaryLineTitle(row, row[code])}>
            {label}
            <span className="ts-salary-mobile-line">
              <SalaryLineAmount amount={row[code]?.amount ?? null} muted={muted} />
              {note && <span className="ts-salary-line-note"> · {note}</span>}
            </span>
          </span>
        );
      })}
      <span
        className={`ts-salary-mobile-amount${muted && row.amount ? ' ts-salary-amount--stale' : ''}`}
        title={amountTitle(salary, row)}
      >
        {formatSalaryAmount(row.amount)}
      </span>
    </div>
  );
};
