/**
 * Плановое удержание сразу нескольким сотрудникам (окно «Плановое удержание» кадров и «Зарплаты», миграция 405).
 * Общие поля — вид, подвид, «С/По месяц», «Последний месяц», комментарий, файлы; сумма в месяц у каждого своя.
 * Пересечение с действующим периодом того же вида и подвида — отказ этого сотрудника (как у одиночного), проверяется
 * у всех под блокировкой сотрудников по возрастанию id: в ответе — все, у кого пересечение, и ничего не записано.
 */
import {
  PayrollBatchStop,
  lockPayrollEmployeesInOrder,
  runPayrollBatch,
  type IPayrollBatchItem,
  type IPayrollBatchRefusal,
  type PayrollBatchOutcome,
} from './payroll-document-batch.service.js';
import {
  findOverlap as findPlannedOverlap,
  insertPlannedDeduction,
  withRefMissing as withPlannedRefMissing,
  type IPlannedDeduction,
  type IPlannedDeductionInput,
  type PlannedDeductionAuditFn,
  type PlannedDeductionRefMissing,
} from './payroll-planned-deductions.service.js';
import {
  copiedThenUploaded,
  lockDeductionCopyFiles,
  type IDeductionCopyFiles,
} from './payroll-deduction-files.js';
import type { INewOneTimeSupplementFile } from './payroll-supplements.service.js';

/** Общие поля плановых пакета (сумма в месяц — у каждого своя). */
export type PlannedDeductionBatchFields = Omit<IPlannedDeductionInput, 'amount'>;

export const addPlannedDeductionBatch = async (input: {
  operationId: string;
  requestHash: string;
  fields: PlannedDeductionBatchFields;
  items: readonly IPayrollBatchItem[];
  actorId: string | null;
  files: readonly INewOneTimeSupplementFile[];
  /** «Копировать»: файлы исходного планового — строки на те же объекты R2 (проверяются под блокировкой ключа). */
  copied?: IDeductionCopyFiles | null;
  /** Текст отказа сотруднику, у которого уже есть пересекающийся период. */
  overlapMessage: (existing: IPlannedDeduction) => string;
  audit?: PlannedDeductionAuditFn<[IPlannedDeduction]>;
}): Promise<PayrollBatchOutcome<IPlannedDeduction, IPayrollBatchRefusal[]> | PlannedDeductionRefMissing> => (
  withPlannedRefMissing(() => runPayrollBatch<IPlannedDeduction, IPayrollBatchRefusal[]>(
    {
      operationId: input.operationId,
      doc: 'planned_deduction',
      requestHash: input.requestHash,
      employeeCount: input.items.length,
    },
    async client => {
      const items = [...input.items].sort((a, b) => a.employeeId - b.employeeId);
      await lockPayrollEmployeesInOrder(client, items.map(item => item.employeeId));
      const refusals: IPayrollBatchRefusal[] = [];
      for (const item of items) {
        const existing = await findPlannedOverlap(client, item.employeeId, { ...input.fields, amount: item.amount }, null);
        if (existing) {
          refusals.push({ employee_id: item.employeeId, code: 'PLANNED_DEDUCTION_EXISTS', error: input.overlapMessage(existing) });
        }
      }
      if (refusals.length > 0) throw new PayrollBatchStop(refusals);
      await lockDeductionCopyFiles(client, input.copied ?? null);
      const files = copiedThenUploaded(input.copied ?? null, input.files);
      const rows: IPlannedDeduction[] = [];
      for (const item of items) {
        const row = await insertPlannedDeduction(client, {
          employeeId: item.employeeId,
          input: { ...input.fields, amount: item.amount },
          actorId: input.actorId,
          files,
          operationId: input.operationId,
        });
        await input.audit?.(client, row);
        rows.push(row);
      }
      return rows;
    },
  ))
);
