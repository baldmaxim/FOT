import { type FC } from 'react';
import { useEmployeeVacationLeft } from '../../hooks/useEmployeeVacationLeft';
import { formatVacationDays } from '../../utils/employeePayslip';
import { formatDate } from '../../utils/formatMoney';

interface IEmployeeVacationLeftRowProps {
  employeeId: number;
}

/**
 * «Остаток отпуска» в «Трудоустройстве» карточки: целые дни, как в ЛК, и день, на который посчитан (у уволенного —
 * день увольнения). Нет права, подрядчик или ошибка — строки нет; остатка 1С нет — прочерк.
 */
export const EmployeeVacationLeftRow: FC<IEmployeeVacationLeftRowProps> = ({ employeeId }) => {
  const { canSee, query } = useEmployeeVacationLeft(employeeId);
  if (!canSee || query.isError || query.data?.staff === false) return null;

  let value = '…';
  if (query.data) {
    const { left } = query.data;
    value = left ? `${formatVacationDays(left.days)} дн. (на ${formatDate(left.until)})` : '—';
  }

  return (
    <div className="ec-info-row">
      <span className="ec-info-label">Остаток отпуска</span>
      <span className="ec-info-val">{value}</span>
    </div>
  );
};
