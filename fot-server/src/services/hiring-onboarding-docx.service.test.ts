import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

import {
  buildOnboardingDocx,
  buildOnboardingDocxFileName,
  formatRubles,
  shortName,
  type IOnboardingDocxForm,
} from './hiring-onboarding-docx.service.js';

const FORM: IOnboardingDocxForm = {
  submitted_at: '2026-12-08T10:00:00Z',
  contract_type: 'labor',
  department_name: 'Отдел <ПТО> & сметы',
  employee_full_name: 'Иванов Иван Иванович',
  position_title: 'Инженер ПТО',
  reports_to: 'Петров П.П.',
  start_date: '2026-12-15',
  schedule_type: '5_2_holidays',
  work_time_from: '09:00',
  work_time_to: '18:00',
  lunch_text: '13:00 до 14:00',
  work_place_type: 'object',
  work_place_text: 'ЖК «Север»',
  probation_type: '3m',
  probation_text: null,
  salary_probation: '120000',
  salary_main: '150000.5',
  salary_base_part: '100000',
  salary_bonus_part: '50000.50',
  extra_travel: true,
  extra_mobile: false,
  extra_workwear: true,
  extra_other: 'Ноутбук $& {x}',
  manager_name: 'Петров Пётр Петрович',
};

/** Текст документа без разметки: абзацы через перевод строки. */
const documentText = async (buffer: Buffer): Promise<{ xml: string; text: string }> => {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml')!.async('string');
  const text = xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return { xml, text };
};

/** Абзац (XML) с данным текстом — чтобы проверить выделение выбранного варианта. */
const paragraphWith = (xml: string, text: string): string => {
  const paragraphs = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g) ?? [];
  const found = paragraphs.find(p => p.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim() === text);
  if (!found) throw new Error(`нет абзаца «${text}»`);
  return found;
};

const isEmphasized = (paragraph: string): boolean => paragraph.includes('<w:b/>') && paragraph.includes('<w:u w:val="single"/>');

describe('Word бланка приёма', () => {
  it('значения строк, выбранные варианты жирным с подчёркиванием, суммы с копейками', async () => {
    const { xml, text } = await documentText(await buildOnboardingDocx(FORM, true));
    for (const value of [
      '08.12.2026', 'Отдел <ПТО> & сметы', 'Иванов Иван Иванович', 'Инженер ПТО', 'Петров П.П.', '15.12.2026',
      'Рабочий день: с 09:00 по 18:00, обед с 13:00 до 14:00',
      'Объект ЖК «Север»',
      'Испытательный период - 120 000,00 руб. на руки',
      'Основной период - 150 000,50 руб. на руки',
      'Основная 100 000,00 руб.',
      'Премиальная 50 000,50 руб.',
      'Ноутбук $& {x}',
      'Руководитель подразделения _________________/ Петров П.П.',
    ]) {
      expect(text, value).toContain(value);
    }
    expect(isEmphasized(paragraphWith(xml, 'Трудовой'))).toBe(true);
    expect(isEmphasized(paragraphWith(xml, 'ГПХ'))).toBe(false);
    expect(isEmphasized(paragraphWith(xml, '5/2 + праздники РФ'))).toBe(true);
    expect(isEmphasized(paragraphWith(xml, '6/1'))).toBe(false);
    expect(isEmphasized(paragraphWith(xml, '3 месяца'))).toBe(true);
    expect(isEmphasized(paragraphWith(xml, 'Спецодежда'))).toBe(true);
    expect(isEmphasized(paragraphWith(xml, 'Безлимитная корпоративная мобильная связь.'))).toBe(false);
    // Невыбранный «Офис» остаётся прочерком.
    expect(text).toContain('Офис _________________');
  });

  it('спецсимволы экранируются — документ остаётся корректным XML', async () => {
    const { xml } = await documentText(await buildOnboardingDocx(FORM, true));
    expect(xml).toContain('Отдел &lt;ПТО&gt; &amp; сметы');
    expect(xml).not.toContain('<ПТО>');
  });

  it('без права на зарплату (ИТ) суммы п. 11–12 не попадают в файл', async () => {
    const { xml, text } = await documentText(await buildOnboardingDocx(FORM, false));
    for (const sum of ['120 000', '150 000', '100 000', '50 000']) {
      expect(xml, sum).not.toContain(sum);
    }
    expect(text).toContain('Испытательный период - __________. на руки');
    expect(text).toContain('Иванов Иван Иванович');
  });

  it('пустой бланк — шаблон с прочерками, без падения', async () => {
    const empty: IOnboardingDocxForm = {
      ...FORM,
      submitted_at: null, contract_type: null, department_name: null, position_title: null, reports_to: null,
      schedule_type: null, work_time_from: null, work_time_to: null, lunch_text: null, work_place_type: null,
      work_place_text: null, probation_type: null, salary_probation: null, salary_main: null, salary_base_part: null,
      salary_bonus_part: null, extra_travel: false, extra_workwear: false, extra_other: null, manager_name: null,
    };
    const { text } = await documentText(await buildOnboardingDocx(empty, true));
    expect(text).toContain('Рабочий день: с ____ по _____, обед с _______');
    expect(text).toContain('Иванов Иван Иванович');
  });
});

describe('форматы', () => {
  it('рубли из NUMERIC::text без float', () => {
    expect(formatRubles('1234567.8')).toBe('1 234 567,80 руб.');
    expect(formatRubles('0.01')).toBe('0,01 руб.');
    expect(formatRubles(null)).toBe('');
    expect(formatRubles('abc')).toBe('');
  });

  it('инициалы и имя файла', () => {
    expect(shortName('Иванов Иван Иванович')).toBe('Иванов И.И.');
    expect(shortName('Иванов')).toBe('Иванов');
    expect(buildOnboardingDocxFileName({ employee_full_name: 'Иванов Иван', start_date: '2026-12-15' }))
      .toBe('Бланк приёма — Иванов И. — 15.12.2026.docx');
  });
});
