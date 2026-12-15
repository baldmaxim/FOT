import { useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { SETTLEMENT_KEYS, useInvalidateSettlements, useSettlementCapability } from '../../hooks/usePayrollSettlements';
import { payrollSettlementsService } from '../../services/payrollSettlementsService';
import { PayrollFixationTab } from './PayrollFixationTab';
import { PayrollRecalcChecksTab } from './PayrollRecalcChecksTab';
import { PayrollRegistryModal } from './registry/PayrollRegistryModal';
import styles from './PayrollSettlements.module.css';

type Tab = 'checks' | 'fix';

/**
 * Кнопка «Перерасчёты (N)» на «Расчётах» и окно с вкладками «Ожидают» и «Закрепление месяца» (миграция 416). N —
 * различия, ждущие решения. Видят — у кого журнал ведомостей 1С; решают и закрепляют — с ключом «Взаиморасчёты».
 */
export const PayrollRecalcsButton: FC<{ className: string }> = ({ className }) => {
  const [open, setOpen] = useState(false);
  const capability = useSettlementCapability();
  const canView = capability.data?.can_view === true;
  const checks = useQuery({
    queryKey: SETTLEMENT_KEYS.checks('pending'),
    queryFn: () => payrollSettlementsService.checks('pending'),
    enabled: canView,
    staleTime: 60_000,
  });
  if (!canView || !capability.data) return null;
  const count = checks.data?.length ?? 0;
  return (
    <>
      <button
        type="button"
        className={className}
        aria-haspopup="dialog"
        title="Перерасчёты закреплённых месяцев и закрепление месяца"
        onClick={() => setOpen(true)}
      >
        Перерасчёты{count > 0 ? ` (${count})` : ''}
      </button>
      {open && (
        <PayrollRecalcsModal
          canEdit={capability.data.can_edit}
          startMonth={capability.data.start_month}
          currentMonth={capability.data.registration_month}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
};

const PayrollRecalcsModal: FC<{ canEdit: boolean; startMonth: string; currentMonth: string; onClose: () => void }> = ({
  canEdit, startMonth, currentMonth, onClose,
}) => {
  const [tab, setTab] = useState<Tab>('checks');
  const invalidate = useInvalidateSettlements();
  return (
    <PayrollRegistryModal title="Перерасчёты" onClose={onClose} closeOnEscape backLabel="Назад к расчётам">
      <div className={styles.tabs} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'checks'}
          className={`${styles.tab} ${tab === 'checks' ? styles.tabActive : ''}`}
          onClick={() => setTab('checks')}
        >
          Ожидают
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'fix'}
          className={`${styles.tab} ${tab === 'fix' ? styles.tabActive : ''}`}
          onClick={() => setTab('fix')}
        >
          Закрепление месяца
        </button>
      </div>
      {tab === 'checks'
        ? <PayrollRecalcChecksTab canEdit={canEdit} registrationMonth={currentMonth} onChanged={invalidate} />
        : <PayrollFixationTab canEdit={canEdit} startMonth={startMonth} currentMonth={currentMonth} onChanged={invalidate} />}
    </PayrollRegistryModal>
  );
};
