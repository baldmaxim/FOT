import { useState } from 'react';
import type { FC } from 'react';
import { X } from 'lucide-react';

import { ModalShell } from '../ui/ModalShell';
import type { ITeamSalaryResponse, TeamSalaryRow } from '../../services/teamSalaryService';
import {
  teamSalaryCellText,
  teamSalaryColumnTitle,
  teamSalaryHeader,
  teamSalaryMonthName,
  teamSalaryReasonText,
} from '../../utils/teamSalary';
import { TeamSalaryBreakdown } from './TeamSalaryBreakdown';
import { useCellPopover } from '../../hooks/useCellPopover';
import { TimesheetCellPopover } from './TimesheetCellPopover';
import styles from './TimesheetTeamSalary.module.css';

/** Столбец «Зарплата» руководителя (миграция 382) — данные для сетки. */
export interface ITimesheetTeamSalaryGridProps {
  data: ITeamSalaryResponse | undefined;
  rows: ReadonlyMap<number, TeamSalaryRow>;
  loading: boolean;
  failed: boolean;
}

interface ICellProps {
  teamSalary: ITimesheetTeamSalaryGridProps;
  employeeId: number;
  employeeName: string;
}

interface IModalProps {
  month: string;
  employeeName: string;
  row: TeamSalaryRow;
  onClose: () => void;
}

/** Расшифровка в окне — на тач-экранах и в мобильной карточке. */
export const TeamSalaryModal: FC<IModalProps> = ({ month, employeeName, row, onClose }) => (
  <ModalShell
    onClose={onClose}
    overlayClassName={styles.overlay}
    containerClassName={styles.modal}
    aria-label={`Зарплата за ${teamSalaryMonthName(month)}`}
  >
    {({ requestClose }) => (
      <>
        <div className={styles.modalHeader}>
          <span className={styles.modalTitle}>Зарплата за {teamSalaryMonthName(month)}</span>
          <button type="button" className={styles.modalClose} onClick={requestClose} aria-label="Закрыть">
            <X size={18} />
          </button>
        </div>
        <div className={styles.modalBody}>
          {row.status === 'ready'
            ? <TeamSalaryBreakdown month={month} employeeName={employeeName} calc={row.calc} />
            : <p className={styles.reason}>{teamSalaryReasonText(row, month)}</p>}
        </div>
      </>
    )}
  </ModalShell>
);

/** Ячейка «Зарплата» десктопной сетки: сумма; наведение — «Расчёт ФОТ», у «—» — причина подсказкой. */
export const TimesheetTeamSalaryCell: FC<ICellProps> = ({ teamSalary, employeeId, employeeName }) => {
  const { data, rows, loading, failed } = teamSalary;
  const row = rows.get(employeeId);
  const ready = row?.status === 'ready' && data ? row : null;
  const { anchorProps, popover, modalOpen, closeModal } = useCellPopover(ready);

  if (loading) return <td className="ts-col-team-salary-sticky ts-team-salary--muted">…</td>;
  if (failed) {
    return <td className="ts-col-team-salary-sticky ts-team-salary--muted" title="Не удалось загрузить зарплату">—</td>;
  }
  if (!data || !row) return <td className="ts-col-team-salary-sticky" />;
  if (!ready) {
    return (
      <td className="ts-col-team-salary-sticky ts-team-salary--muted" title={teamSalaryReasonText(row, data.month) ?? undefined}>
        —
      </td>
    );
  }

  return (
    <td className="ts-col-team-salary-sticky">
      <button
        {...anchorProps}
        type="button"
        className={styles.amountButton}
        aria-label={`Зарплата за ${teamSalaryMonthName(data.month)}: ${teamSalaryCellText(ready)} — расшифровка`}
      >
        {teamSalaryCellText(ready)}
      </button>
      {popover && (
        <TimesheetCellPopover {...popover}>
          <TeamSalaryBreakdown month={data.month} employeeName={employeeName} calc={ready.calc} />
        </TimesheetCellPopover>
      )}
      {modalOpen && (
        <TeamSalaryModal month={data.month} employeeName={employeeName} row={ready} onClose={closeModal} />
      )}
    </td>
  );
};

/** Шапка столбца: «Зарплата · окт.» с подсказкой о месяце и дате следующего. */
export const TimesheetTeamSalaryHeader: FC<{ teamSalary: ITimesheetTeamSalaryGridProps }> = ({ teamSalary }) => {
  const { data } = teamSalary;
  return (
    <th
      className="ts-col-team-salary-sticky"
      title={data ? teamSalaryColumnTitle(data) : 'Зарплата за прошлый месяц — к выплате, без НДФЛ'}
    >
      {data ? teamSalaryHeader(data.month) : 'Зарплата'}
    </th>
  );
};

/** Мобильная карточка: строка «Зарплата · окт.: 139 942,00» под ФИО; нажатие — окно с расшифровкой. */
export const TimesheetTeamSalaryMobileRow: FC<ICellProps> = ({ teamSalary, employeeId, employeeName }) => {
  const { data, rows, loading, failed } = teamSalary;
  const row = rows.get(employeeId);
  const ready = row?.status === 'ready' && data ? row : null;
  const [modalFor, setModalFor] = useState<TeamSalaryRow | null>(null);
  const modalOpen = ready !== null && modalFor === ready;

  if (loading) return <div className="ts-team-salary-mobile-row ts-team-salary--muted">Зарплата: …</div>;
  if (failed) return <div className="ts-team-salary-mobile-row ts-team-salary--muted">Зарплата: не удалось загрузить</div>;
  if (!data || !row) return null;
  const label = `${teamSalaryHeader(data.month)}:`;
  if (!ready) {
    return (
      <div className="ts-team-salary-mobile-row">
        <span className="ts-team-salary-mobile-label">{label}</span>
        <span className="ts-team-salary--muted">— {teamSalaryReasonText(row, data.month)}</span>
      </div>
    );
  }
  return (
    <div className="ts-team-salary-mobile-row">
      <span className="ts-team-salary-mobile-label">{label}</span>
      <button
        type="button"
        className={styles.mobileAmountButton}
        onClick={() => setModalFor(ready)}
        aria-label={`Зарплата за ${teamSalaryMonthName(data.month)}: ${teamSalaryCellText(ready)} — расшифровка`}
      >
        {teamSalaryCellText(ready)}
      </button>
      {modalOpen && (
        <TeamSalaryModal month={data.month} employeeName={employeeName} row={ready} onClose={() => setModalFor(null)} />
      )}
    </div>
  );
};
