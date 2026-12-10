/**
 * Разовое удержание сразу нескольким сотрудникам (окно «Удержание» кадров и «Зарплаты», миграция 405). Общие поля —
 * вид, подвид, месяц, место и дата нарушения (у вида с признаком), комментарий, файлы; сумма у каждого своя.
 * Файлы загружены в R2 один раз — строки всех удержаний ссылаются на одни и те же ключи (r2_key не уникален, 403).
 * Права и отказы по сотрудникам (приём, увольнение, месяц из 1С) проверяет контроллер до записи, как у одиночного.
 */
import type { IStaffDeductionViolation } from './staff-deduction-violation.js';
import {
  insertStaffDeduction,
  resolveDeductionViolation,
  withStaffDeductionRefMissing,
  type IStaffDeduction,
  type IStaffDeductionInput,
  type StaffDeductionAuditFn,
  type StaffDeductionRefMissing,
} from './staff-deductions.service.js';
import {
  PayrollBatchStop,
  runPayrollBatch,
  type IPayrollBatchItem,
  type PayrollBatchOutcome,
} from './payroll/payroll-document-batch.service.js';
import {
  copiedThenUploaded,
  lockDeductionCopyFiles,
  type IDeductionCopyFiles,
} from './payroll/payroll-deduction-files.js';
import type { INewOneTimeSupplementFile } from './payroll/payroll-supplements.service.js';

/** Общие поля удержаний пакета (сумма — у каждого своя). */
export type StaffDeductionBatchFields = Omit<IStaffDeductionInput, 'amount'>;

/** Отказ всего пакета: вида уже нет или у вида с признаком нет места и даты. */
export type StaffDeductionBatchStop = 'kind_missing' | 'place_required';

export const addStaffDeductionBatch = async (input: {
  operationId: string;
  requestHash: string;
  fields: StaffDeductionBatchFields;
  items: readonly IPayrollBatchItem[];
  files: readonly INewOneTimeSupplementFile[];
  /** «Копировать»: файлы исходного удержания — строки на те же объекты R2 (проверяются под блокировкой ключа). */
  copied?: IDeductionCopyFiles | null;
  audit?: StaffDeductionAuditFn<[IStaffDeduction]>;
}): Promise<PayrollBatchOutcome<IStaffDeduction, StaffDeductionBatchStop> | StaffDeductionRefMissing> => (
  withStaffDeductionRefMissing(() => runPayrollBatch<IStaffDeduction, StaffDeductionBatchStop>(
    {
      operationId: input.operationId,
      doc: 'one_time_deduction',
      requestHash: input.requestHash,
      employeeCount: input.items.length,
    },
    async client => {
      const resolved = await resolveDeductionViolation(client, { ...input.fields, amount: 0 });
      if (typeof resolved === 'string') throw new PayrollBatchStop<StaffDeductionBatchStop>(resolved);
      const violation: IStaffDeductionViolation = resolved;
      await lockDeductionCopyFiles(client, input.copied ?? null);
      const files = copiedThenUploaded(input.copied ?? null, input.files);
      const rows: IStaffDeduction[] = [];
      // По возрастанию id — тот же порядок, что у остальных пакетов (одиночное удержание сотрудника не блокирует).
      for (const item of [...input.items].sort((a, b) => a.employeeId - b.employeeId)) {
        const created = await insertStaffDeduction(
          client,
          item.employeeId,
          { ...input.fields, amount: item.amount },
          violation,
          files,
          input.operationId,
        );
        await input.audit?.(client, created);
        rows.push(created);
      }
      return rows;
    },
  ))
);
