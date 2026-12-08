import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import type { IEmployeePayslipReady } from '../services/employeePayslipService';
import { buildPayslipDocument } from './payslipDocument';
import { buildPayslipPdf } from './payslipPdf';

const sp = (text: string): string => text.replace(/[\u00a0\u202f]/g, ' ');

// Есенов, октябрь 2026 — как на экране ЛК (скриншот 04.12.2026).
const yesenov: IEmployeePayslipReady = {
  state: 'ready',
  month: '2026-10',
  full_name: 'Есенов Максим Николаевич',
  position_name: 'Разработчик',
  period_from: '2026-10-01',
  period_to: '2026-10-31',
  worked_days: { workday: 22, dayoff: 0 },
  schedules: [{ name: 'ОФИС пятидневка + рос.праздники + пт 7 час', from: '2026-10-01', to: '2026-10-31' }],
  salary_parts: [],
  accruals: [
    { key: 'contract', code: 'contract', name: null, amount: '180000.00' },
    { key: 'travel', code: 'travel', name: null, amount: '2730.00' },
  ],
  accrued_total: '182730.00',
  deductions: [],
  deducted_total: '0.00',
  net_total: '182730.00',
  payouts: [
    { payment_method: 'Аванс', date: '2026-11-03', amount: '55000.50' },
    { payment_method: 'Зарплата за месяц', date: '2026-11-18', amount: '55000.50' },
    { payment_method: 'Премии', date: '2026-11-27', amount: '72729.00' },
  ],
  paid_total: '182730.00',
  balance: '0.00',
  viewed_at: '2026-12-03T11:57:00Z',
};

const font = (name: string): Uint8Array => readFileSync(fileURLToPath(new URL(`../../public/fonts/${name}`, import.meta.url)));
const fonts = { regular: font('LiberationSans-Regular.ttf'), bold: font('LiberationSans-Bold.ttf') };

describe('расчётный лист для файла', () => {
  it('Есенов, октябрь: строки в порядке экрана, без «Сальдо» и «Предоставлен»', () => {
    const doc = buildPayslipDocument(yesenov);
    expect(doc.title).toBe('Расчётный лист за октябрь 2026');
    expect(doc.name).toBe('Есенов М.Н.');
    expect(doc.fileName).toBe('Расчётный лист Есенов М.Н. 2026-10');
    expect(doc.schedules).toBe('График месяца: «ОФИС пятидневка + рос.праздники + пт 7 час»');
    const lines = doc.sections.map(section => [
      section.title,
      sp(section.meta ?? ''),
      ...section.rows.map(row => sp(`${row.label} ${row.notes.join(' ')} ${row.amount}`.replace(/ +/g, ' '))),
      sp(`${section.total?.label} ${section.total?.amount}`),
    ]);
    expect(lines).toEqual([
      ['Начислено за 22 дня', 'с 01.10.2026 по 31.10.2026 · отработано 22 раб., 0 вых.',
        'Разработчик 180 000,00', 'Проезд 2 730,00', 'Всего начислено 182 730,00'],
      ['Удержано', '', 'Всего удержано 0,00'],
      ['', '', 'Итого 182 730,00'],
      ['Выплачено', '', 'Аванс 03.11.2026 55 000,50', 'Зарплата за месяц 18.11.2026 55 000,50',
        'Премии 27.11.2026 72 729,00', 'Всего выплачено 182 730,00'],
    ]);
    expect(JSON.stringify(doc)).not.toMatch(/Сальдо|Просмотрен|Предоставлен/);
  });

  it('месяц без ведомостей — без «Выплачено»', () => {
    const doc = buildPayslipDocument({ ...yesenov, payouts: [], paid_total: null, balance: null });
    expect(doc.sections.map(section => section.title)).toEqual(['Начислено за 22 дня', 'Удержано', '']);
  });

  it('PDF собирается и читается: одна страница A4, заголовок документа', async () => {
    const bytes = await buildPayslipPdf(yesenov, fonts);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe('Расчётный лист Есенов М.Н. 2026-10');
    expect(Math.round(parsed.getPage(0).getWidth())).toBe(595);
  });

  it('длинный листок — на несколько страниц, без падения', async () => {
    const accruals = Array.from({ length: 80 }, (_, i) => ({ key: `s${i}`, code: null, name: `Разовая доплата за работу на объекте ЖК «Северный», корпус ${i}`, amount: '1000.00' }));
    const bytes = await buildPayslipPdf({ ...yesenov, accruals }, fonts);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
  });
});
