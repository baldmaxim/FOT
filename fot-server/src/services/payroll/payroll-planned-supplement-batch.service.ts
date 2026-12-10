/**
 * Плановая доплата сразу нескольким сотрудникам (окно «Плановая доплата» «Зарплаты», миграция 405). Общие поля —
 * «Дата начала», «Дата окончания», комментарий; сумма у каждого своя. Как одиночное добавление (savePlannedSupplement с
 * onlyIfNone): новая доплата рядом с прежними, полный дубль действующей (сумма, даты, комментарий) — отказ этого
 * сотрудника; проверяется у всех под блокировкой по возрастанию id, в ответе — все с дублем, и ничего не записано.
 * Строка журнала 369 пишется с operation_id; её правка — новая строка без него.
 */
import type { PoolClient } from 'pg';

import {
  PayrollBatchStop,
  lockPayrollEmployeesInOrder,
  runPayrollBatch,
  type IPayrollBatchItem,
  type IPayrollBatchRefusal,
  type PayrollBatchOutcome,
} from './payroll-document-batch.service.js';
import {
  insertPlannedPeriod,
  readPlannedPeriods,
  resolvePlannedValue,
  samePlannedValue,
} from './payroll-planned-supplement-rows.js';
import type { IPlannedSupplementValue } from './payroll-terms.service.js';

/** Общие поля плановых доплат пакета; comment — null без комментария. */
export interface IPlannedSupplementBatchFields {
  dateFrom: string;
  /** null — бессрочно. */
  dateTo: string | null;
  comment: string | null;
}

/** Записанная доплата сотрудника — для аудита. */
export interface IPlannedSupplementBatchRow {
  employeeId: number;
  value: IPlannedSupplementValue;
}

export const addPlannedSupplementBatch = async (input: {
  operationId: string;
  requestHash: string;
  fields: IPlannedSupplementBatchFields;
  items: readonly IPayrollBatchItem[];
  createdBy: string;
  existsMessage: string;
  audit?: (client: PoolClient, row: IPlannedSupplementBatchRow) => Promise<void>;
}): Promise<PayrollBatchOutcome<IPlannedSupplementBatchRow, IPayrollBatchRefusal[]>> => (
  runPayrollBatch<IPlannedSupplementBatchRow, IPayrollBatchRefusal[]>(
    {
      operationId: input.operationId,
      doc: 'planned_supplement',
      requestHash: input.requestHash,
      employeeCount: input.items.length,
    },
    async client => {
      const items = [...input.items].sort((a, b) => a.employeeId - b.employeeId);
      await lockPayrollEmployeesInOrder(client, items.map(item => item.employeeId));
      const values = items.map(item => ({
        employeeId: item.employeeId,
        value: { amount: item.amount, ...input.fields } satisfies IPlannedSupplementValue,
      }));
      const refusals: number[] = [];
      for (const { employeeId, value } of values) {
        const resolved = resolvePlannedValue(value, null);
        const periods = await readPlannedPeriods(client, employeeId);
        if (periods.some(period => samePlannedValue(period, resolved))) refusals.push(employeeId);
      }
      if (refusals.length > 0) {
        throw new PayrollBatchStop<IPayrollBatchRefusal[]>(refusals.map(employeeId => ({
          employee_id: employeeId,
          code: 'SUPPLEMENT_EXISTS',
          error: input.existsMessage,
        })));
      }
      for (const row of values) {
        await insertPlannedPeriod(client, {
          employeeId: row.employeeId,
          value: resolvePlannedValue(row.value, null),
          createdBy: input.createdBy,
          operationId: input.operationId,
        });
        await input.audit?.(client, row);
      }
      return values;
    },
  )
);
