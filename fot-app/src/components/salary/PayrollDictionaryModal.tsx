import { lazy, Suspense, useId, useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Ban, BedDouble, CalendarDays, CircleMinus, CirclePlus, HandCoins, HeartPulse, Lock, ReceiptText, TimerOff, X } from 'lucide-react';

import { useAuth } from '../../contexts/AuthContext';
import { FSS_KEYS, payrollFssService } from '../../services/payrollFssService';
import { PAYOUTS_1C_KEYS, payroll1cPayoutsService } from '../../services/payroll1cPayoutsService';
import { ModalShell } from '../ui/ModalShell';
import { DeductionKindsEditor } from './DeductionKindsEditor';
import { PayrollRatesEditor } from './PayrollRatesEditor';
import { PayrollSectionAccessList } from './PayrollSectionAccessList';
import { CompensationStopRegistry } from './registry/CompensationStopRegistry';
import { DeductionRegistry } from './registry/DeductionRegistry';
import { DormitoryRegistry } from './registry/DormitoryRegistry';
import { OvertimeStopRegistry } from './registry/OvertimeStopRegistry';
import { RemainderBlockRegistry } from './registry/RemainderBlockRegistry';
import { SalaryByDaysRegistry } from './registry/SalaryByDaysRegistry';
import { SupplementRegistry } from './registry/SupplementRegistry';
import modal from './PayrollModal.module.css';
import styles from './PayrollDictionary.module.css';

const PayslipsModal = lazy(() => import('./PayslipsModal').then(m => ({ default: m.PayslipsModal })));
const FssRegistriesModal = lazy(() => import('./FssRegistriesModal').then(m => ({ default: m.FssRegistriesModal })));
const Deductions1cModal = lazy(() => import('./Deductions1cModal').then(m => ({ default: m.Deductions1cModal })));

interface IPayrollDictionaryModalProps {
  /** «Расчётные листы»: месяц, если в ЛК не показан ни один, — последний из выбранных на «Расчётах». */
  payslipsInitialMonth: string;
  /** «Расчётные листы»: месяцы выбора — как у «Расчётов». */
  payslipsMonthOptions: string[];
  onClose: () => void;
}

/** Окно поверх «Справочника»; открыто одно. */
type RegistryWindow =
  | 'dormitory' | 'stops' | 'supplements' | 'overtime' | 'byDays' | 'payslips' | 'deductions' | 'fss' | 'deductions1c'
  | 'remainderBlocks';

/**
 * Окно «Справочник» на «Расчётах»: виды удержаний, ставки и кому доступен раздел. Каждая правка
 * сохраняется сразу — общей кнопки «Сохранить» нет. Без права правки списки только показываются;
 * «Доступ к разделу» — всегда только просмотр. В шапке слева — «Общежитие» (кто живёт и кому доплата за
 * общежитие), «Без проезда», «Без переработки», «Расчёты по дням» (кому оклад по дням, а не по часам табеля),
 * «Расчётные листы», «Реестры ФСС» (прямые выплаты СФР из 1С, галочка «Отражать в ЗП»; видит весь штат, как «Ведомости
 * 1С»), «Удержания 1С» (займ, исп. документ, третье лицо, банк. издержки из 1С — только чтение, те же права), «Блокировка
 * премии» (кому 1С не отдаёт «Остаток к выплате», миграция 420; видит правка «Ведомостей 1С»); справа, у крестика, — «Доплата» (в ней — вкладки
 * «Доплата за месяц», «Плановые доплаты» и «Квартира») и «Удержания» (удержания сотрудников). Каждая — своим окном поверх.
 */
export const PayrollDictionaryModal: FC<IPayrollDictionaryModalProps> = ({
  payslipsInitialMonth, payslipsMonthOptions, onClose,
}) => {
  const titleId = useId();
  const { canEditPage } = useAuth();
  // Справочники, «Без проезда», «Без переработки» и «Расчёты по дням» — те же ключи, что у сервера (payroll.routes: deductionsEdit).
  const canEdit = canEditPage('/salary/terms') || canEditPage('/salary/payments');
  // Проживание, доплаты и сумма удержания — это условия оплаты (termsEdit).
  const canEditTerms = canEditPage('/salary/terms');
  // Открыто окно таблицы — Escape закрывает его, а не «Справочник».
  const [opened, setOpened] = useState<RegistryWindow | null>(null);
  // «Реестры ФСС» — кому открыт журнал «Ведомости 1С» (весь штат): кнопку видит только он.
  const fssCapability = useQuery({
    queryKey: FSS_KEYS.capability,
    queryFn: ({ signal }) => payrollFssService.capability(signal),
  });
  // «Блокировка премии» — тем, кто нажимает «К выплате» (правка «Ведомостей 1С»): тот же кеш, что у «Расчётов».
  const payoutsCapability = useQuery({
    queryKey: PAYOUTS_1C_KEYS.capability,
    queryFn: ({ signal }) => payroll1cPayoutsService.capability(signal),
    staleTime: 5 * 60_000,
  });
  const close = () => setOpened(null);

  return (
    <ModalShell
      onClose={onClose}
      overlayClassName={modal.overlay}
      containerClassName={styles.container}
      closeOnEscape={opened === null}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <>
          <header className={`${modal.header} ${styles.header}`}>
            <div className={`${modal.headerText} ${styles.headerTitle}`}>
              <h2 id={titleId} className={modal.title}>Справочник</h2>
            </div>
            <div className={styles.headerActions}>
              <button type="button" className={styles.headerButton} onClick={() => setOpened('dormitory')}>
                <BedDouble size={16} aria-hidden="true" />
                <span>Общежитие</span>
              </button>
              <button type="button" className={styles.headerButton} onClick={() => setOpened('stops')}>
                <Ban size={16} aria-hidden="true" />
                <span>Без проезда</span>
              </button>
              <button type="button" className={styles.headerButton} onClick={() => setOpened('overtime')}>
                <TimerOff size={16} aria-hidden="true" />
                <span>Без переработки</span>
              </button>
              <button type="button" className={styles.headerButton} onClick={() => setOpened('byDays')}>
                <CalendarDays size={16} aria-hidden="true" />
                <span>Расчёты по дням</span>
              </button>
              <button type="button" className={styles.headerButton} aria-haspopup="dialog" onClick={() => setOpened('payslips')}>
                <ReceiptText size={16} aria-hidden="true" />
                <span>Расчётные листы</span>
              </button>
              {fssCapability.data?.can_view && (
                <button type="button" className={styles.headerButton} aria-haspopup="dialog" onClick={() => setOpened('fss')}>
                  <HeartPulse size={16} aria-hidden="true" />
                  <span>Реестры ФСС</span>
                </button>
              )}
              {fssCapability.data?.can_view && (
                <button type="button" className={styles.headerButton} aria-haspopup="dialog" onClick={() => setOpened('deductions1c')}>
                  <HandCoins size={16} aria-hidden="true" />
                  <span>Удержания 1С</span>
                </button>
              )}
              {payoutsCapability.data?.can_edit && (
                <button type="button" className={styles.headerButton} aria-haspopup="dialog" onClick={() => setOpened('remainderBlocks')}>
                  <Lock size={16} aria-hidden="true" />
                  <span>Блокировка премии</span>
                </button>
              )}
              <div className={styles.headerActionsEnd}>
                <button type="button" className={styles.headerButton} onClick={() => setOpened('supplements')}>
                  <CirclePlus size={16} aria-hidden="true" />
                  <span>Доплата</span>
                </button>
                <button type="button" className={styles.headerButton} onClick={() => setOpened('deductions')}>
                  <CircleMinus size={16} aria-hidden="true" />
                  <span>Удержания</span>
                </button>
              </div>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>

          <div className={`${modal.body} ${styles.columns}`}>
            <DeductionKindsEditor canEdit={canEdit} />
            <PayrollRatesEditor canEdit={canEdit} />
            <PayrollSectionAccessList />
          </div>

          {opened === 'dormitory' && <DormitoryRegistry canEdit={canEdit} onClose={close} />}
          {opened === 'stops' && <CompensationStopRegistry canEdit={canEdit} onClose={close} />}
          {opened === 'supplements' && <SupplementRegistry canEdit={canEditTerms} onClose={close} />}
          {opened === 'overtime' && <OvertimeStopRegistry canEdit={canEdit} onClose={close} />}
          {opened === 'byDays' && <SalaryByDaysRegistry canEdit={canEdit} onClose={close} />}
          {opened === 'remainderBlocks' && <RemainderBlockRegistry onClose={close} />}
          {opened === 'deductions' && <DeductionRegistry canEdit={canEditTerms} onClose={close} />}
          {opened === 'fss' && (
            <Suspense fallback={null}>
              <FssRegistriesModal initialMonth={payslipsInitialMonth} monthOptions={payslipsMonthOptions} onClose={close} />
            </Suspense>
          )}
          {opened === 'deductions1c' && (
            <Suspense fallback={null}>
              <Deductions1cModal initialMonth={payslipsInitialMonth} monthOptions={payslipsMonthOptions} onClose={close} />
            </Suspense>
          )}
          {opened === 'payslips' && (
            <Suspense fallback={null}>
              <PayslipsModal
                initialMonth={payslipsInitialMonth}
                monthOptions={payslipsMonthOptions}
                // Месяц ЛК и доступ к листку — правка «Расчётов», как у сервера (paymentsEdit).
                canEdit={canEditPage('/salary/payments')}
                onClose={close}
              />
            </Suspense>
          )}
        </>
      )}
    </ModalShell>
  );
};
