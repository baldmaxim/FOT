/**
 * Сверка «Остатка к выплате» для 1С (GET /payroll/remainder) на БД — только чтение (запускать на роли только для
 * чтения: заодно доказывает, что путь ничего не пишет). Обходит месяц порциями тем же кодом, что метод, и печатает:
 *  - строки по причинам «не готово», Σ «Суммы» / выплат / остатка готовых строк;
 *  - время каждой порции (по нему — лимит по умолчанию);
 *  - строки ведомостей без сотрудника.
 * С --xlsx — один лист по людям: только готовые строки с ненулевым остатком, словами — из чего он (для месяца, где
 * «Премии» 1С уже пришли, у готовых строк должно быть 0,00).
 * С --screen — у каждой готовой строки остаток экрана «Расчёты» его же путём (getCalcColumns с preliminary, как
 * calc-columns?preliminary=1, минус «Выплаты на карту» по способам, как calcRemainderAmount) против остатка API, по id.
 * Экранный путь читает вне снимка API — расхождение перепроверить повторным прогоном.
 *
 *   DATABASE_POOL_MAX=2 npx tsx scripts/check-payroll-remainder-api.ts --month 2026-10 [--org 7736255508] [--limit 200]
 *     [--screen] [--xlsx ../temp/pz/декабрь/Сверка_остатка_к_выплате_2026-10.xlsx]
 */
import { performance } from 'node:perf_hooks';

const argValue = (name: string): string | null => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
};

const load = async <T>(path: string): Promise<T> => {
  const module = await import(path) as Record<string, unknown> & { default?: Record<string, unknown> };
  return { ...(module.default ?? {}), ...module } as T;
};

const rub = (cents: number): string => (cents / 100).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cents = (amount: string | null): number => (amount === null ? 0 : Math.round(Number(amount) * 100));

interface IReportRow {
  employeeId: number;
  fullName: string | null;
  organization: string;
  net: number;
  paid: number;
  fss: number;
  deductions: number;
  remainder: number;
  byMethod: string;
}

async function main(): Promise<void> {
  const month = argValue('--month');
  if (!month || !/^\d{4}-\d{2}$/.test(month)) throw new Error('Нужен --month YYYY-MM');
  const organizationInn = argValue('--org');
  const limit = Number(argValue('--limit') ?? '200');
  const xlsxPath = argValue('--xlsx');
  const withScreen = process.argv.includes('--screen');

  const pg = await load<typeof import('../src/config/postgres.js')>('../src/config/postgres.js');
  const service = await load<typeof import('../src/services/payroll/payroll-remainder-1c.service.js')>(
    '../src/services/payroll/payroll-remainder-1c.service.js');
  const columns = await load<typeof import('../src/services/payroll/payroll-calc-columns.service.js')>(
    '../src/services/payroll/payroll-calc-columns.service.js');
  const fssSql = await load<typeof import('../src/services/payroll/payroll-fss.sql.js')>('../src/services/payroll/payroll-fss.sql.js');
  const deductionsService = await load<typeof import('../src/services/payroll/payroll-1c-deductions.service.js')>(
    '../src/services/payroll/payroll-1c-deductions.service.js');
  // Экранный путь фиксирует бригаду закрытого месяца (запись) — на роли только для чтения это будет видно ошибкой.
  const screenReq = { user: { id: 'check-payroll-remainder' } } as unknown as import('../src/types/index.js').AuthenticatedRequest;
  let screenChecked = 0;
  const screenMismatches: string[] = [];
  /** Остаток экрана: calc.net (preliminary) − Σ «Выплат на карту» по способам − «ФСС в ЗП» − удержания 1С, в копейках. */
  const screenRemainders = async (ids: number[]): Promise<Map<number, number | null>> => {
    const calc = await columns.getCalcColumns(ids, [month], screenReq, undefined, { preliminary: true });
    const payouts = await pg.query<{ employee_id: number; amount: string }>(
      `SELECT l.employee_id, d.payment_method, SUM(l.amount)::text AS amount
         ${columns.payoutLinesSql('l.employee_id = ANY($1::int[])', '$2')}
        GROUP BY l.employee_id, d.payment_method`,
      [ids, [`${month}-01`]],
    );
    const paid = new Map<number, number>();
    for (const row of payouts) paid.set(Number(row.employee_id), (paid.get(Number(row.employee_id)) ?? 0) + cents(row.amount));
    const fss = await pg.query<{ employee_id: number; amount: string }>(
      fssSql.fssSalaryLinesSql('p.employee_id = ANY($1::int[])', '$2'), [ids, [`${month}-01`]],
    );
    for (const row of fss) paid.set(Number(row.employee_id), (paid.get(Number(row.employee_id)) ?? 0) + cents(row.amount));
    const deductions = await deductionsService.loadDeductions1c(ids, [month]);
    for (const [id, item] of deductions) paid.set(id, (paid.get(id) ?? 0) + cents(item.counted));
    return new Map(ids.map(id => {
      const net = calc.get(id)?.net ?? null;
      return [id, net === null ? null : cents(net) - (paid.get(id) ?? 0)];
    }));
  };

  const reasons = new Map<string, number>();
  const report: IReportRow[] = [];
  const unmatched = new Map<string, { name: string; amount: string; doc: string; method: string }>();
  let total = 0;
  let ready = 0;
  let netSum = 0;
  let paidSum = 0;
  let remainderSum = 0;
  let zero = 0;
  let negative = 0;
  let afterId: number | null = null;
  const pageMs: number[] = [];
  do {
    const started = performance.now();
    // Без отметок «К выплате»: сверяется сам остаток (с ними положительный без отметки был бы not_approved).
    const page = await service.listPayrollRemainder({ month, organizationInn, employeeIds: null, afterId, limit }, { requireApproval: false });
    pageMs.push(Math.round(performance.now() - started));
    for (const line of page.unmatched) {
      unmatched.set(`${line.doc_guid}|${line.full_name_1c}|${line.amount}`, {
        name: line.full_name_1c, amount: line.amount, doc: `${line.doc_number} от ${line.doc_date}`, method: line.payment_method,
      });
    }
    for (const row of page.rows) {
      total += 1;
      const diag = page.diagnostics.get(row.employee_id)!;
      if (!row.ready) {
        for (const reason of row.reasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        continue;
      }
      ready += 1;
      const remainder = cents(row.remainder);
      netSum += cents(diag.net);
      paidSum += cents(diag.paid);
      remainderSum += remainder;
      if (remainder === 0) zero += 1;
      if (remainder < 0) negative += 1;
      if (remainder !== 0) {
        const methods = new Map<string, number>();
        for (const payout of diag.payouts) methods.set(payout.method, (methods.get(payout.method) ?? 0) + cents(payout.amount));
        report.push({
          employeeId: row.employee_id,
          fullName: row.full_name,
          organization: row.organization?.name ?? '',
          net: cents(diag.net),
          paid: cents(diag.paid),
          fss: cents(diag.fss),
          deductions: cents(diag.deductions_1c),
          remainder,
          byMethod: [...methods].map(([method, amount]) => `${method} ${rub(amount)}`).join('; ') || 'выплат нет',
        });
      }
    }
    if (withScreen) {
      const readyRows = page.rows.filter(row => row.ready);
      const screen = readyRows.length > 0 ? await screenRemainders(readyRows.map(row => row.employee_id)) : new Map();
      for (const row of readyRows) {
        screenChecked += 1;
        const onScreen = screen.get(row.employee_id) ?? null;
        if (onScreen !== cents(row.remainder)) {
          screenMismatches.push(`${row.employee_id} ${row.full_name ?? ''}: API ${row.remainder}, экран ${onScreen === null ? '—' : rub(onScreen)}`);
        }
      }
    }
    afterId = page.nextAfterId;
    process.stdout.write(`порция ${pageMs.length}: ${page.rows.length} чел., ${pageMs[pageMs.length - 1]} мс\n`);
  } while (afterId !== null);

  console.log(`\nМесяц ${month}${organizationInn ? `, организация ${organizationInn}` : ''}: строк ${total}, готовы ${ready}`);
  console.log(`  готовые: «Сумма» ${rub(netSum)}, выплачено ${rub(paidSum)}, остаток ${rub(remainderSum)}`);
  console.log(`  остаток 0,00 — ${zero}, больше нуля — ${ready - zero - negative}, минус — ${negative}`);
  console.log('  не готовы по причинам (у строки может быть несколько):');
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`    ${reason}: ${count}`);
  console.log(`  ведомости без сотрудника: ${unmatched.size}`);
  for (const line of unmatched.values()) console.log(`    ${line.name} — ${line.method} ${line.amount} (${line.doc})`);
  if (withScreen) {
    console.log(`  сверка с экраном: готовых строк ${screenChecked}, расходится ${screenMismatches.length}`);
    for (const line of screenMismatches.slice(0, 50)) console.log(`    ${line}`);
  }
  const sorted = [...pageMs].sort((a, b) => a - b);
  console.log(`  порции: ${pageMs.length}, медиана ${sorted[Math.floor(sorted.length / 2)]} мс, максимум ${sorted[sorted.length - 1]} мс`);

  if (xlsxPath) {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Ненулевой остаток');
    sheet.columns = [
      { header: 'ID_FOT', key: 'id', width: 9 },
      { header: 'Сотрудник', key: 'name', width: 38 },
      { header: 'Организация', key: 'org', width: 18 },
      { header: 'Остаток к выплате', key: 'remainder', width: 18 },
      { header: 'Из чего', key: 'why', width: 110 },
    ];
    for (const row of report.sort((a, b) => Math.abs(b.remainder) - Math.abs(a.remainder))) {
      sheet.addRow({
        id: row.employeeId,
        name: row.fullName ?? '',
        org: row.organization,
        remainder: row.remainder / 100,
        why: `«Сумма» ФОТ ${rub(row.net)} − выплачено 1С ${rub(row.paid)} (${row.byMethod})`
          + (row.fss !== 0 ? ` − ФСС в ЗП ${rub(row.fss)}` : '')
          + (row.deductions !== 0 ? ` − удержания 1С ${rub(row.deductions)}` : '')
          + (row.remainder < 0 ? ' — переплата' : ' — не доплачено'),
      });
    }
    sheet.getColumn('remainder').numFmt = '#,##0.00';
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    await workbook.xlsx.writeFile(xlsxPath);
    console.log(`\nФайл: ${xlsxPath} (${report.length} строк)`);
  }
  await pg.closeDb();
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
