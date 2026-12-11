import { type FC } from 'react';
import { useEmployeeVacationLeft } from '../../hooks/useEmployeeVacationLeft';
import { formatVacationDays } from '../../utils/employeePayslip';
import { formatDate } from '../../utils/formatMoney';
import { moscowTodayIso } from '../../utils/moscowDate';

interface IEmployeeVacationLeftRowProps {
  employeeId: number;
}

/**
 * «Остаток отпуска» в «Трудоустройстве» карточки: целые дни, как в ЛК. Остаток на сегодня — без даты; у уволенного он
 * на день увольнения — дата в скобках (как в ЛК). Нет права, подрядчик или ошибка — строки нет; остатка 1С нет — прочерк.
 */
export const EmployeeVacationLeftRow: FC<IEmployeeVacationLeftRowProps> = ({ employeeId }) => {
  const { canSee, query } = useEmployeeVacationLeft(employeeId);
  if (!canSee || query.isError || query.data?.staff === false) return null;

  let value = '…';
  if (query.data) {
    const { left } = query.data;
    if (!left) value = '—';
    else {
      const days = `${formatVacationDays(left.days)} дн.`;
      value = left.until === moscowTodayIso() ? days : `${days} (на ${formatDate(left.until)})`;
    }
  }

  return (
    <div className="ec-info-row">
      <span className="ec-info-label">Остаток отпуска</span>
      <span className="ec-info-val">{value}</span>
    </div>
  );
};
