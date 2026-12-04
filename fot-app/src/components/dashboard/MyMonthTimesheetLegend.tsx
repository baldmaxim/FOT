import type { FC } from 'react';
import { WEEKEND_NOT_APPROVED_LEGEND } from '../../utils/employeeWeekendApproval';
import styles from './MyMonthTimesheet.module.css';

/** Легенда календаря ЛК (MyMonthTimesheet). */
export const MyMonthTimesheetLegend: FC = () => (
  <div className={styles.legend}>
    <span><i className={`${styles.dot} ${styles.cellWork}`}/>Работа</span>
    <span><i className={`${styles.dot} ${styles.cellUnderwork}`}/>Недоработка</span>
    <span><i className={`${styles.dot} ${styles.cellRemote}`}/>Удалёнка</span>
    <span><i className={`${styles.dot} ${styles.cellSick}`}/>Больничный</span>
    <span><i className={`${styles.dot} ${styles.cellVacation}`}/>Отпуск</span>
    <span><i className={`${styles.dot} ${styles.cellWeekend}`}/>Выходной по графику</span>
    <span><i className={`${styles.dot} ${styles.cellHoliday}`}/>Нерабочий день</span>
    <span><i className={`${styles.dot} ${styles.cellPreHoliday}`}/>Сокращённый день</span>
    <span><i className={`${styles.dot} ${styles.cellAbsent}`}/>Неявка</span>
    <span><i className={`${styles.dot} ${styles.dotNotApproved}`}/>{WEEKEND_NOT_APPROVED_LEGEND}</span>
    <span><i className={`${styles.dotReq} ${styles.reqPending}`}/>Заявка на рассмотрении</span>
    <span><i className={`${styles.dotReq} ${styles.reqApproved}`}/>Согласовано</span>
    <span><i className={`${styles.dotReq} ${styles.reqRejected}`}/>Отклонено</span>
  </div>
);
