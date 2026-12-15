import { useCallback, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import type { IPayrollRemainderApprovalView } from '../components/salary/PayrollSelectCells';
import type { CheckboxSelectionState } from '../components/ui/TriStateCheckbox';
import { PAYOUTS_1C_KEYS, payroll1cPayoutsService } from '../services/payroll1cPayoutsService';
import type { IPayrollTermsRow, PayrollPaidMonths } from '../services/payrollService';
import {
  payrollRemainderApprovalsService,
  REMAINDER_APPROVALS_KEYS,
  type IRemainderApproval,
  type IRemainderExport,
} from '../services/payrollRemainderApprovalsService';
import type { IRemainderMonthBlock } from '../services/payrollRemainderBlocksService';
import {
  remainderMarkText,
  summarizeApprovalSelection,
  type IApprovalSelectionSummary,
} from '../utils/payrollRemainderApproval';

interface IUsePayrollRemainderApprovalArgs {
  /** «Расчёты» (на «Условиях оплаты» отметок нет). */
  enabled: boolean;
  /** Экран на виду: запросы только тогда. */
  active: boolean;
  /** Месяцы показанных строк: отметки — только при одном месяце. */
  months: PayrollPaidMonths | null;
  /** Строки таблицы — с фильтрами, как на экране. */
  rows: IPayrollTermsRow[];
  /** Все порции и расчёт ФОТ загружены: суммы на экране окончательные. */
  loaded: boolean;
}

export interface IPayrollRemainderApprovalState {
  /** Кнопка «К выплате» есть (правка «Ведомостей 1С»). */
  canEdit: boolean;
  /** Можно отправлять и снимать: один месяц, всё загружено; иначе — почему нельзя. */
  available: boolean;
  unavailableReason: string | undefined;
  month: string | null;
  selecting: boolean;
  toggleSelecting: () => void;
  selectedCount: number;
  summary: IApprovalSelectionSummary;
  rows: IPayrollTermsRow[];
  /** После отправки, снятия или блокировки: выбор очищается, отметки перечитываются. */
  finish: () => void;
  /** Для таблицы: пометки под «Остатком» и галочки в «№». */
  table: IPayrollRemainderApprovalView | undefined;
}

const NO_APPROVALS: ReadonlyMap<number, IRemainderApproval> = new Map();
const NO_EXPORTS: ReadonlyMap<number, IRemainderExport> = new Map();
const NO_BLOCKS: ReadonlyMap<number, IRemainderMonthBlock> = new Map();
const NO_SELECTION: ReadonlySet<number> = new Set();

/**
 * «К выплате» на «Расчётах» (миграция 391): режим выбора строк (галочки в «№», в шапке — все строки таблицы по
 * фильтрам), что уйдёт при отправке и пометки под «Остатком» — «к выплате» / «изменился», с подтверждением 1С
 * (миграция 394) — «1С взяла» / «выплачено 1С» / «изменился после выгрузки в 1С», «Блокировка премии» (420) —
 * «заблокировано: причина». Права — capability «Ведомостей 1С»
 * (тот же кеш, что у кнопки журнала): отметки видит журнал, отправляет правка. Смена месяца снимает выбор.
 */
export const usePayrollRemainderApproval = ({
  enabled, active, months, rows, loaded,
}: IUsePayrollRemainderApprovalArgs): IPayrollRemainderApprovalState => {
  const capability = useQuery({
    queryKey: PAYOUTS_1C_KEYS.capability,
    queryFn: ({ signal }) => payroll1cPayoutsService.capability(signal),
    enabled: enabled && active,
    staleTime: 5 * 60_000,
  });
  const canEdit = enabled && capability.data?.can_edit === true;
  const canView = enabled && capability.data?.can_view_journal === true;
  const month = Array.isArray(months) && months.length === 1 ? months[0] : null;

  const approvalsQuery = useQuery({
    queryKey: REMAINDER_APPROVALS_KEYS.month(month ?? ''),
    queryFn: ({ signal }) => payrollRemainderApprovalsService.list(month as string, signal),
    enabled: canView && active && month !== null,
    staleTime: 30_000,
  });
  const approvals = useMemo(
    () => (month === null || !approvalsQuery.data ? NO_APPROVALS
      : new Map(approvalsQuery.data.approvals.map(approval => [approval.employee_id, approval]))),
    [month, approvalsQuery.data],
  );
  // Подтверждения 1С (миграция 394): «1С взяла» / «выплачено 1С» / «изменился после выгрузки в 1С».
  const exports = useMemo(
    () => (month === null || !approvalsQuery.data ? NO_EXPORTS
      : new Map(approvalsQuery.data.exports.map(item => [item.employee_id, item]))),
    [month, approvalsQuery.data],
  );
  // «Блокировка премии» (420): «заблокировано: причина», «Отправить к выплате» их не шлёт.
  const blocks = useMemo(
    () => (month === null || !approvalsQuery.data ? NO_BLOCKS
      : new Map(approvalsQuery.data.blocks.map(item => [item.employee_id, item]))),
    [month, approvalsQuery.data],
  );

  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(NO_SELECTION);
  // Другой месяц — другие суммы: выбор снимается. Паттерн «состояние из прошлого рендера» вместо setState-в-effect.
  const [shownMonth, setShownMonth] = useState(month);
  if (shownMonth !== month) {
    setShownMonth(month);
    setSelecting(false);
    setSelected(NO_SELECTION);
  }

  const available = canEdit && month !== null && loaded;
  const unavailableReason = !canEdit ? undefined
    : month === null ? 'Выберите один месяц'
      : !loaded ? 'Дождитесь, пока загрузятся все строки и расчёт' : undefined;

  const toggleSelecting = useCallback(() => {
    setSelecting(prev => !prev);
    setSelected(NO_SELECTION);
  }, []);
  const onToggle = useCallback((employeeId: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  }, []);
  const onToggleAll = useCallback((checked: boolean) => {
    setSelected(checked ? new Set(rows.map(row => row.employee_id)) : NO_SELECTION);
  }, [rows]);

  // Считаются только выбранные строки, которые сейчас в таблице: кнопки действуют на то, что видно.
  const selectedCount = useMemo(() => rows.reduce((count, row) => count + (selected.has(row.employee_id) ? 1 : 0), 0), [rows, selected]);
  const allState: CheckboxSelectionState = selectedCount === 0 ? 'none' : selectedCount === rows.length ? 'all' : 'partial';
  const summary = useMemo(
    () => summarizeApprovalSelection(rows, selected, approvals, blocks, exports),
    [rows, selected, approvals, blocks, exports],
  );

  const marks = useMemo(() => {
    const result = new Map<number, string>();
    if (approvals.size === 0 && exports.size === 0 && blocks.size === 0) return result;
    for (const row of rows) {
      const mark = remainderMarkText(row, approvals.get(row.employee_id), exports.get(row.employee_id), blocks.get(row.employee_id));
      if (mark) result.set(row.employee_id, mark);
    }
    return result;
  }, [rows, approvals, exports, blocks]);

  const table = useMemo<IPayrollRemainderApprovalView | undefined>(() => (
    enabled
      ? { marks, selection: selecting ? { selected, onToggle, allState, onToggleAll } : null }
      : undefined
  ), [enabled, marks, selecting, selected, onToggle, allState, onToggleAll]);

  const queryClient = useQueryClient();
  const finish = useCallback(() => {
    setSelected(NO_SELECTION);
    if (month !== null) void queryClient.invalidateQueries({ queryKey: REMAINDER_APPROVALS_KEYS.month(month) });
  }, [month, queryClient]);

  return {
    canEdit,
    available,
    unavailableReason,
    month,
    selecting,
    toggleSelecting,
    selectedCount,
    summary,
    rows,
    finish,
    table,
  };
};
