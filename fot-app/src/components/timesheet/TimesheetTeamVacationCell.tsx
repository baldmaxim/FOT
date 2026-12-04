import { useState } from 'react';
import type { FC } from 'react';
import { X } from 'lucide-react';

import { ModalShell } from '../ui/ModalShell';
import type { ITeamVacationResponse, ITeamVacationRow } from '../../services/teamVacationService';
import { teamVacationCellText } from '../../utils/teamVacation';
import { TeamVacationBreakdown } from './TeamVacationBreakdown';
import { useCellPopover } from '../../hooks/useCellPopover';
import { TimesheetCellPopover } from './TimesheetCellPopover';
import salaryStyles from './TimesheetTeamSalary.module.css';
import styles from './TimesheetTeamVacation.module.css';

/** Столбец «Отпуск» руководителя — данные для сетки. */
export interface ITimesheetTeamVacationGridProps {
  data: ITeamVacationResponse | undefined;
  rows: ReadonlyMap<number, ITeamVacationRow>;
  loading: boolean;
  failed: boolean;
}

interface ICellProps {
  teamVacation: ITimesheetTeamVacationGridProps;
  employeeId: number;
  employeeName: string;
}

const cellLabel = (row: ITeamVacationRow): string => (
  row.balance ? `Отпуск: остаток ${teamVacationCellText(row.balance)} — расшифровка` : 'Отпуск: остаток не посчитан — расшифровка'
);

interface IModalProps {
  data: ITeamVacationResponse;
  employeeName: string;
  row: ITeamVacationRow;
  onClose: () => void;
}

/** Расшифровка в окне — на тач-экранах и в мобильной карточке. */
const TeamVacationModal: FC<IModalProps> = ({ data, employeeName, row, onClose }) => (
  <ModalShell
    onClose={onClose}
    overlayClassName={salaryStyles.overlay}
    containerClassName={salaryStyles.modal}
    aria-label="Отпуск"
  >
    {({ requestClose }) => (
      <>
        <div className={salaryStyles.modalHeader}>
          <span className={salaryStyles.modalTitle}>Отпуск</span>
          <button type="button" className={salaryStyles.modalClose} onClick={requestClose} aria-label="Закрыть">
            <X size={18} />
          </button>
        </div>
        <div className={salaryStyles.modalBody}>
          <TeamVacationBreakdown employeeName={employeeName} row={row} today={data.today} year={data.year} />
        </div>
      </>
    )}
  </ModalShell>
);

/** Ячейка «Отпуск» десктопной сетки: остаток целыми днями; наведение — остаток, итоги и отпуска года. */
export const TimesheetTeamVacationCell: FC<ICellProps> = ({ teamVacation, employeeId, employeeName }) => {
  const { data, rows, loading, failed } = teamVacation;
  const row = data ? rows.get(employeeId) ?? null : null;
  const { anchorProps, popover, modalOpen, closeModal } = useCellPopover(row);

  if (loading) return <td className="ts-col-team-vacation-sticky ts-team-salary--muted">…</td>;
  if (failed) {
    return <td className="ts-col-team-vacation-sticky ts-team-salary--muted" title="Не удалось загрузить отпуска">—</td>;
  }
  // Нет в составе текущего месяца (ушёл из отдела раньше) — пусто.
  if (!data || !row) return <td className="ts-col-team-vacation-sticky" />;

  return (
    <td className={`ts-col-team-vacation-sticky${row.balance ? '' : ' ts-team-salary--muted'}`}>
      <button
        {...anchorProps}
        type="button"
        className={`${salaryStyles.amountButton} ${styles.cellButton}`}
        aria-label={cellLabel(row)}
      >
        {row.balance ? teamVacationCellText(row.balance) : '—'}
      </button>
      {popover && (
        <TimesheetCellPopover {...popover}>
          <TeamVacationBreakdown employeeName={employeeName} row={row} today={data.today} year={data.year} />
        </TimesheetCellPopover>
      )}
      {modalOpen && <TeamVacationModal data={data} employeeName={employeeName} row={row} onClose={closeModal} />}
    </td>
  );
};

/** Шапка столбца. */
export const TimesheetTeamVacationHeader: FC = () => (
  <th className="ts-col-team-vacation-sticky" title="Остаток ежегодного отпуска на сегодня, дней">Отпуск</th>
);

/** Мобильная карточка: строка «Отпуск: 15 дн.» под ФИО; нажатие — окно с расшифровкой. */
export const TimesheetTeamVacationMobileRow: FC<ICellProps> = ({ teamVacation, employeeId, employeeName }) => {
  const { data, rows, loading, failed } = teamVacation;
  const row = data ? rows.get(employeeId) ?? null : null;
  const [modalFor, setModalFor] = useState<ITeamVacationRow | null>(null);
  const modalOpen = row !== null && modalFor === row;

  if (loading) return <div className="ts-team-salary-mobile-row ts-team-salary--muted">Отпуск: …</div>;
  if (failed) return <div className="ts-team-salary-mobile-row ts-team-salary--muted">Отпуск: не удалось загрузить</div>;
  if (!data || !row) return null;
  return (
    <div className="ts-team-salary-mobile-row">
      <span className="ts-team-salary-mobile-label">Отпуск:</span>
      <button
        type="button"
        className={salaryStyles.mobileAmountButton}
        onClick={() => setModalFor(row)}
        aria-label={cellLabel(row)}
      >
        {row.balance ? teamVacationCellText(row.balance) : '—'}
      </button>
      {modalOpen && <TeamVacationModal data={data} employeeName={employeeName} row={row} onClose={() => setModalFor(null)} />}
    </div>
  );
};
