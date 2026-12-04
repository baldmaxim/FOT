import { useState, type FC } from 'react';
import { Download } from 'lucide-react';

import { useToast } from '../../contexts/ToastContext';
import type { IEmployeePayslipReady } from '../../services/employeePayslipService';
import styles from '../../pages/employee/PayslipPage.module.css';

interface IPayslipDownloadButtonProps {
  payslip: IEmployeePayslipReady;
}

/** «Скачать» в ЛК: расчётный лист PDF — тот же, что на экране; библиотека PDF и шрифт грузятся по клику. */
export const PayslipDownloadButton: FC<IPayslipDownloadButtonProps> = ({ payslip }) => {
  const { error: showError } = useToast();
  const [busy, setBusy] = useState(false);

  const download = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const { downloadPayslipPdf } = await import('../../utils/payslipPdf');
      await downloadPayslipPdf(payslip);
    } catch (err) {
      console.error('Расчётный лист PDF не собрался:', err);
      showError('Не удалось скачать расчётный лист');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button type="button" className={styles.download} onClick={() => { void download(); }} disabled={busy}>
      <Download size={16} aria-hidden="true" />
      {busy ? 'Готовлю…' : 'Скачать'}
    </button>
  );
};
