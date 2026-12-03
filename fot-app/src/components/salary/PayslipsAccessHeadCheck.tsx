import type { FC } from 'react';

import type { IPayslipDepartmentCounts } from '../../utils/payrollPayslips';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessHeadCheckProps {
  /** Выбранный отдел (с бригадами): сотрудников в месяце и у скольких доступ. */
  counts: IPayslipDepartmentCounts;
  departmentName: string;
  /** «Всем сотрудникам» включено — галочки не действуют. */
  accessAll: boolean;
  /** Правка «Расчётов» и не идёт запрос. */
  enabled: boolean;
  /** Клик: окно подтверждения «Доступ в ЛК — отделу». */
  onRequest: () => void;
}

/**
 * Галочка в заголовке «Доступ в ЛК», когда выбран отдел: стоит — доступ у всех его сотрудников, наполовину — у части.
 * Клик доступ не меняет — открывает подтверждение для всего отдела.
 */
export const PayslipsAccessHeadCheck: FC<IPayslipsAccessHeadCheckProps> = ({
  counts, departmentName, accessAll, enabled, onRequest,
}) => {
  const all = accessAll || (counts.total > 0 && counts.granted === counts.total);
  const some = !all && counts.granted > 0;
  return (
    <label className={styles.headCheck} title={`Доступ в ЛК: ${departmentName}`}>
      <input
        type="checkbox"
        // Наполовину — только свойством DOM, атрибута нет.
        ref={element => { if (element) element.indeterminate = some; }}
        checked={all}
        disabled={!enabled || accessAll || counts.total === 0}
        onChange={onRequest}
        aria-label={`Доступ в ЛК всему отделу: ${departmentName}`}
      />
    </label>
  );
};
