// Перенос незакрытых записей блока «Пересчёт» (348) во взаиморасчёты (416) — решение пользователя 10.12.2026.
//
// Сначала сухой прогон: по каждой записи и месяцу «было» (прежние условия на нынешнем табеле — восстановленная база),
// «стало», разница (её потом покажет «Перерасчёты → Ожидают») и выплачено 1С. Сверить разницу с блоком «Пересчёт»
// карточки до копейки. Потом --apply: по сотруднику одна транзакция — редакции backfill, движения, позиции, закрытие
// записей 348; сотрудник с непосчитанным месяцем не трогается. Повтор безопасен (операция — UUID из хеша).
//
// ПОСЛЕ миграции 416 и выкатки бэкенда с ней.
//
// Usage:
//   npx tsx scripts/settlement-backfill-348.ts                          # сухой прогон, отчёт xlsx
//   npx tsx scripts/settlement-backfill-348.ts --employees=2,15         # только эти сотрудники
//   npx tsx scripts/settlement-backfill-348.ts --apply                  # перенести
//   --out=путь.xlsx — куда отчёт (по умолчанию payroll-imports/ в корне FOT)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import ExcelJS from 'exceljs';

import { closeDb } from '../src/config/postgres.js';
import {
  applyBackfillEmployee,
  planBackfill,
  type IBackfillApplied,
  type IBackfillEmployee,
} from '../src/services/payroll/payroll-settlement.backfill.js';

const { values } = parseArgs({ args: process.argv.slice(2), strict: true, options: {
  apply: { type: 'boolean', default: false }, employees: { type: 'string' }, out: { type: 'string' },
} });

const EMPLOYEES = (() => {
  if (values.employees === undefined) return null;
  const ids = values.employees.split(',').map(Number);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('--employees ожидает id сотрудников через запятую');
  return ids;
})();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = values.out
  ? path.resolve(values.out)
  : path.join(ROOT, 'payroll-imports', `settlement-backfill-348-${new Date().toISOString().slice(0, 10)}${values.apply ? '-apply' : ''}.xlsx`);

const STATUS_LABELS: Record<string, string> = {
  ready: 'перенесётся', exists: 'уже в учёте', new_period: 'не переносится', failed: 'не посчитан',
};
const APPLIED_LABELS: Record<IBackfillApplied['status'], string> = {
  applied: 'перенесено', replayed: 'уже было перенесено', skipped: 'не перенесено',
};
const money = (amount: string | null): number | null => (amount === null ? null : Number(amount));

const writeReport = async (plans: readonly IBackfillEmployee[], applied: ReadonlyMap<number, IBackfillApplied>): Promise<void> => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('По людям');
  sheet.columns = [
    { header: 'ID', key: 'id', width: 8 },
    { header: 'Сотрудник', key: 'name', width: 34 },
    { header: 'Запись 348', key: 'record', width: 11 },
    { header: 'Месяц', key: 'month', width: 10 },
    { header: 'Было (прежние условия)', key: 'was', width: 18 },
    { header: 'Стало', key: 'became', width: 16 },
    { header: 'Разница', key: 'difference', width: 16 },
    { header: 'Выплачено 1С', key: 'paid', width: 16 },
    { header: 'Месяц', key: 'status', width: 16 },
    { header: 'Сотрудник', key: 'applied', width: 20 },
    { header: 'Причина', key: 'reason', width: 60 },
  ];
  for (const plan of plans) {
    const outcome = applied.get(plan.employee_id);
    const rows = plan.lines.length > 0 ? plan.lines : [null];
    for (const line of rows) {
      sheet.addRow({
        id: plan.employee_id,
        name: plan.full_name ?? '',
        record: line?.record_id ?? plan.record_ids.join(', '),
        month: line?.month ?? '—',
        was: money(line?.was ?? null),
        became: money(line?.became ?? null),
        difference: money(line?.difference ?? null),
        paid: money(line?.paid ?? null),
        status: line ? STATUS_LABELS[line.status] : 'месяцев в блоке нет',
        applied: outcome ? APPLIED_LABELS[outcome.status] : (plan.ok ? 'готов' : 'не готов'),
        reason: line?.reason ?? outcome?.reason ?? '',
      });
    }
  }
  for (const key of ['was', 'became', 'difference', 'paid']) sheet.getColumn(key).numFmt = '#,##0.00';
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  await workbook.xlsx.writeFile(OUT);
};

const main = async (): Promise<void> => {
  const plans = await planBackfill(EMPLOYEES);
  const applied = new Map<number, IBackfillApplied>();
  if (values.apply) {
    for (const plan of plans) applied.set(plan.employee_id, await applyBackfillEmployee(plan));
  }
  await writeReport(plans, applied);
  const lines = plans.flatMap(plan => plan.lines);
  const count = (status: string): number => lines.filter(line => line.status === status).length;
  console.log(`Записей 348 у ${plans.length} сотрудников; месяцев: перенесётся ${count('ready')}, уже в учёте ${count('exists')}, `
    + `с ноября ${count('new_period')}, не посчитано ${count('failed')}`);
  console.log(`Готовы к переносу: ${plans.filter(plan => plan.ok).length} из ${plans.length}`);
  if (values.apply) {
    const done = [...applied.values()];
    console.log(`Перенесено: ${done.filter(item => item.status === 'applied').length}, уже было: `
      + `${done.filter(item => item.status === 'replayed').length}, пропущено: ${done.filter(item => item.status === 'skipped').length}`);
  } else {
    console.log('Сухой прогон: ничего не записано. Перенос — с --apply.');
  }
  console.log(`Отчёт: ${OUT}`);
};

main()
  .catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
