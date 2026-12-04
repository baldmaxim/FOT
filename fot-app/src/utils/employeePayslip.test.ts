import { describe, expect, it } from 'vitest';

import {
  accruedTitle,
  formatPayslipAmount,
  formatPayslipRate,
  formatPayslipViewedAt,
  formatVacationDays,
  payslipLineFormula,
  payslipShortName,
  payslipLineLabel,
} from './employeePayslip';

const nbsp = (text: string): string => text.replace(/\s/g, ' ');

describe('расчётный лист в ЛК: подписи и формат', () => {
  it('подписи статей — как в карточке «Зарплаты»; доля бригады и вид удержания — свои', () => {
    expect(payslipLineLabel({ code: 'contract', name: null })).toBe('По трудовому договору');
    expect(payslipLineLabel({ code: 'travel', name: null })).toBe('Проезд');
    expect(payslipLineLabel({ code: 'brigade', name: null })).toBe('Выработка бригады');
    expect(payslipLineLabel({ code: null, name: 'Спецодежда' })).toBe('Спецодежда');
  });

  it('«Начислено за N дней» со склонением; без дней — просто «Начислено»', () => {
    expect(accruedTitle({ workday: 21, dayoff: 0 })).toBe('Начислено за 21 день');
    expect(accruedTitle({ workday: 17, dayoff: 3 })).toBe('Начислено за 20 дней');
    expect(accruedTitle({ workday: 22, dayoff: 0 })).toBe('Начислено за 22 дня');
    expect(accruedTitle(null)).toBe('Начислено');
  });

  it('суммы с копейками, оклад и остаток отпуска — без лишних нулей', () => {
    expect(formatPayslipAmount('182730.00').replace(/\s/g, ' ')).toBe('182 730,00');
    expect(formatPayslipRate('180000.00').replace(/\s/g, ' ')).toBe('180 000');
    expect(formatPayslipRate('730.5000')).toBe('730,5');
  });

  it('остаток отпуска — целыми днями, дробь отбрасывается', () => {
    expect(formatVacationDays('15.62')).toBe('15');
    expect(formatVacationDays('15.30')).toBe('15');
    expect(formatVacationDays('16.00')).toBe('16');
    expect(formatVacationDays('0.62')).toBe('0');
    expect(formatVacationDays('-0.40')).toBe('0');
    expect(formatVacationDays('-3.40')).toBe('-3');
    expect(formatVacationDays('15.999999')).toBe('16');
  });

  it('ФИО в шапке листка — фамилия и инициалы без пробела', () => {
    expect(payslipShortName('Есенов Максим Николаевич')).toBe('Есенов М.Н.');
    expect(payslipShortName(' Ким  Ольга ')).toBe('Ким О.');
    expect(payslipShortName('Мамаджанов Фарход Ахмад угли')).toBe('Мамаджанов Ф.А.');
    expect(payslipShortName('Алиева Айгуль Рустам кызы')).toBe('Алиева А.Р.');
    expect(payslipShortName('Пашаева')).toBe('Пашаева');
    expect(payslipShortName('есенов максим николаевич')).toBe('есенов М.Н.');
  });

  it('формула строки расчёта — как в «Расчётах»: Есенов, октябрь', () => {
    expect(payslipLineFormula({
      key: 'contract', code: 'contract', name: null, amount: '180000.00', days: { worked: 22, norm: 22 },
      parts: [{
        kind: 'salary', from: '2026-10-01', to: '2026-10-31', salary: '180000.00', bonus: '0.00', days: 22, norm: 22,
        rounding: 'whole', amount: '180000.00',
      }],
    }).map(nbsp)).toEqual(['оклад 180 000,00 × 22 / 22 дн.']);
    expect(payslipLineFormula({
      key: 'travel', code: 'travel', name: null, amount: '2730.00',
      parts: [{ kind: 'travel', rate: '2730.00', days: 22, norm: 22, amount: '2730.00' }],
    }).map(nbsp)).toEqual(['ставка 2 730,00 × 22 / 22 дн.']);
  });

  it('доля бригады без отдела и веса — формула та же', () => {
    expect(payslipLineFormula({
      key: 'brigade', code: 'brigade', name: null, amount: '50000.00',
      parts: [{
        kind: 'brigade', object_name: 'Дом 56', output: '1000000.00', ktu_tenths: 10, counted_minutes: 10560,
        total_weight: 2112000, amount: '50000.00',
      }],
    }).map(nbsp)).toEqual(['Дом 56: выработка 1 000 000,00 × КТУ 1 × 176 ч / 3520 (Σ КТУ × ч объекта) = 50 000,00']);
  });

  it('без частей (прошлые месяцы, удержания) — без формулы', () => {
    expect(payslipLineFormula({ key: 'contract', code: 'contract', name: null, amount: '1.00' })).toEqual([]);
    expect(payslipLineFormula({ key: 'k', code: null, name: 'Спецодежда', amount: '1.00', parts: [] })).toEqual([]);
  });

  it('время просмотра — по Москве', () => {
    expect(formatPayslipViewedAt('2026-12-03T11:05:07Z')).toBe('03.12.2026 в 14:05');
    expect(formatPayslipViewedAt('2026-12-31T21:30:00Z')).toBe('01.01.2027 в 00:30');
    expect(formatPayslipViewedAt('не дата')).toBeNull();
  });
});
