/**
 * Word «Бланк заявки на приём на работу» (приказ №2 от 30.01.2026, приложение 1) — только выгрузка полей FOT.
 * Бланк заполняют и правят лишь в FOT; файл обратно не загружается.
 *
 * Шаблон — templates/hiring-application-form.docx (копия бланка отдела кадров). Строки таблицы находятся по тексту
 * подписи, варианты (маркированные абзацы) — по своему тексту: выбранный — жирным с подчёркиванием, прочерки
 * «____» заменяются значением. Значения экранируются. Без права на зарплату (ИТ) п. 11–12 остаются прочерками.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import JSZip from 'jszip';

const TEMPLATE_PATH = path.resolve(__dirname, '../../templates/hiring-application-form.docx');
const DOCUMENT_PART = 'word/document.xml';

export interface IOnboardingDocxForm {
  submitted_at: string | null;
  contract_type: string | null;
  department_name: string | null;
  employee_full_name: string;
  position_title: string | null;
  reports_to: string | null;
  start_date: string;
  schedule_type: string | null;
  work_time_from: string | null;
  work_time_to: string | null;
  lunch_text: string | null;
  work_place_type: string | null;
  work_place_text: string | null;
  probation_type: string | null;
  probation_text: string | null;
  salary_probation: string | null;
  salary_main: string | null;
  salary_base_part: string | null;
  salary_bonus_part: string | null;
  extra_travel: boolean;
  extra_mobile: boolean;
  extra_workwear: boolean;
  extra_other: string | null;
  manager_name: string | null;
}

export const escapeXml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  // Управляющие символы (кроме табуляции и переводов строк) ломают XML документа.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

const unescapeXml = (value: string): string => value
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');

const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();

/** 2026-12-15 → 15.12.2026 */
export const formatRuDate = (iso: string | null): string => {
  if (!iso) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : '';
};

/** «150000.5» → «150 000,50 руб.»; пусто — ''. Строка из PG (NUMERIC::text), без float. */
export const formatRubles = (value: string | null): string => {
  if (value == null || value === '') return '';
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return '';
  const integer = match[1].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return `${integer},${fraction} руб.`;
};

/** «08:00:00» → «08:00» */
const formatTime = (value: string | null): string => (value ? value.slice(0, 5) : '');

/** «Иванов Иван Иванович» → «Иванов И.И.» */
export const shortName = (fullName: string | null): string => {
  if (!fullName) return '';
  const [last, ...rest] = fullName.trim().split(/\s+/);
  const initials = rest.map(part => `${part.charAt(0).toUpperCase()}.`).join('');
  return initials ? `${last} ${initials}` : last;
};

const SCHEDULE_TEXT: Record<string, string> = {
  '5/2 + праздники РФ': '5_2_holidays',
  '5/2 + 2 субботы': '5_2_2sat',
  '5/2 + 2 субботы + праздники РФ': '5_2_2sat_holidays',
  '5/2 + 1 суббота + праздники РФ': '5_2_1sat_holidays',
  '6/1': '6_1',
  '7/0': '7_0',
};

const CONTRACT_TEXT: Record<string, string> = {
  'Трудовой': 'labor',
  'ГПХ': 'gph',
  'Срочный': 'fixed_term',
};

const paragraphText = (paragraphXml: string): string => {
  const parts = [...paragraphXml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(match => match[1]);
  return unescapeXml(parts.join(''));
};

const RUN_SIZE = '<w:sz w:val="24"/><w:szCs w:val="24"/>';

/** Абзац с тем же оформлением (pPr), но одним прогоном текста. */
const rewriteParagraph = (paragraphXml: string, text: string, emphasis: boolean): string => {
  const open = /^<w:p(?:\s[^>]*)?>/.exec(paragraphXml)?.[0] ?? '<w:p>';
  // Маркер списка рисуется по свойствам знака абзаца: в шаблоне у «Срочный» и «3 месяца» он жирный сам по себе —
  // выделение маркера тоже ставим только выбранному варианту.
  const pPr = (/<w:pPr>[\s\S]*?<\/w:pPr>/.exec(paragraphXml)?.[0] ?? '')
    .replace(/<w:b\/>|<w:bCs\/>|<w:u\s[^>]*\/>/g, '')
    .replace(/<w:rPr>/, emphasis ? '<w:rPr><w:b/><w:bCs/>' : '<w:rPr>');
  const rPr = `<w:rPr>${emphasis ? '<w:b/><w:bCs/><w:u w:val="single"/>' : ''}${RUN_SIZE}</w:rPr>`;
  return `${open}${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
};

/** Прочерки «____» (с точкой после) → значение; пустое значение оставляет прочерк. */
const fillBlanks = (text: string, values: string[]): string => {
  let index = 0;
  return text.replace(/_{2,}\.?/g, (blank) => {
    const value = values[index++];
    return value ? value : blank;
  });
};

type ParagraphRule = (text: string, paragraphXml: string) => string | null;

const buildParagraphRule = (form: IOnboardingDocxForm, showSalary: boolean): ParagraphRule => {
  const salary = (value: string | null): string => (showSalary ? formatRubles(value) : '');
  return (text, paragraphXml) => {
    const key = normalize(text);
    if (CONTRACT_TEXT[key]) return rewriteParagraph(paragraphXml, key, form.contract_type === CONTRACT_TEXT[key]);
    if (SCHEDULE_TEXT[key]) return rewriteParagraph(paragraphXml, key, form.schedule_type === SCHEDULE_TEXT[key]);
    if (key.startsWith('Рабочий день: с')) {
      return rewriteParagraph(paragraphXml, fillBlanks(key, [
        formatTime(form.work_time_from),
        formatTime(form.work_time_to),
        form.lunch_text?.trim() ?? '',
      ]), false);
    }
    if (key.startsWith('Офис _')) {
      const chosen = form.work_place_type === 'office';
      return rewriteParagraph(paragraphXml, chosen ? fillBlanks(key, [form.work_place_text?.trim() ?? '']) : key, chosen);
    }
    if (key.startsWith('Объект _')) {
      const chosen = form.work_place_type === 'object';
      return rewriteParagraph(paragraphXml, chosen ? fillBlanks(key, [form.work_place_text?.trim() ?? '']) : key, chosen);
    }
    if (key === '3 месяца') return rewriteParagraph(paragraphXml, key, form.probation_type === '3m');
    if (key.startsWith('Иное_')) {
      const chosen = form.probation_type === 'other';
      return rewriteParagraph(paragraphXml, chosen ? fillBlanks(key, [` ${form.probation_text?.trim() ?? ''}`.trimEnd()]) : key, chosen);
    }
    if (key.startsWith('Испытательный период -')) {
      const value = salary(form.salary_probation);
      return rewriteParagraph(paragraphXml, fillBlanks(key, [value]), value !== '');
    }
    if (key.startsWith('Основной период -')) {
      const value = salary(form.salary_main);
      return rewriteParagraph(paragraphXml, fillBlanks(key, [value]), value !== '');
    }
    if (key.startsWith('Основная _')) {
      const value = salary(form.salary_base_part);
      return rewriteParagraph(paragraphXml, fillBlanks(key, [value]), value !== '');
    }
    if (key.startsWith('Премиальная _')) {
      const value = salary(form.salary_bonus_part);
      return rewriteParagraph(paragraphXml, fillBlanks(key, [value]), value !== '');
    }
    if (key.startsWith('Компенсация проезда')) return rewriteParagraph(paragraphXml, key, form.extra_travel);
    if (key.startsWith('Безлимитная корпоративная')) return rewriteParagraph(paragraphXml, key, form.extra_mobile);
    if (key === 'Спецодежда') {
      const own = rewriteParagraph(paragraphXml, key, form.extra_workwear);
      const other = form.extra_other?.trim();
      // «Иное» в п. 14 — отдельным пунктом того же списка.
      return other ? own + rewriteParagraph(paragraphXml, other, true) : own;
    }
    if (key.startsWith('Руководитель подразделения')) {
      const name = shortName(form.manager_name);
      return name ? rewriteParagraph(paragraphXml, `Руководитель подразделения _________________/ ${name}`, false) : null;
    }
    return null;
  };
};

/** Простые строки таблицы: подпись (начало, без пробелов) → значение в третьей ячейке. */
const buildRowValues = (form: IOnboardingDocxForm): Array<[string, string]> => [
  ['Датазаполнения', formatRuDate(form.submitted_at)],
  ['Подразделение', form.department_name?.trim() ?? ''],
  ['ФИОработника', form.employee_full_name.trim()],
  ['Должность', form.position_title?.trim() ?? ''],
  ['Подчинение', form.reports_to?.trim() ?? ''],
  ['Датавыхода', formatRuDate(form.start_date)],
];

// Пустой абзац <w:p …/> — первой альтернативой: иначе «открывающий» тег проглотил бы следующий абзац.
const PARAGRAPH_RE = /<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
const CELL_RE = /<w:tc>[\s\S]*?<\/w:tc>/g;

const fillRow = (rowXml: string, rowValues: Array<[string, string]>): string => {
  const cells = rowXml.match(CELL_RE);
  if (!cells || cells.length < 3) return rowXml;
  const label = paragraphText(cells[1]).replace(/\s+/g, '');
  const entry = rowValues.find(([prefix]) => label.startsWith(prefix));
  if (!entry || !entry[1]) return rowXml;
  const valueCell = cells[2];
  const firstParagraph = valueCell.match(PARAGRAPH_RE)?.[0];
  if (!firstParagraph) return rowXml;
  // Функция вместо строки замены: «$&» и прочие $-шаблоны в значении не должны раскрываться.
  const filledCell = valueCell.replace(firstParagraph, () => rewriteParagraph(firstParagraph, entry[1], false));
  return rowXml.replace(valueCell, () => filledCell);
};

/** Заполненный document.xml (чистая функция — для тестов без файла). */
export function fillOnboardingDocumentXml(xml: string, form: IOnboardingDocxForm, showSalary: boolean): string {
  // Сначала варианты по тексту шаблона, потом значения строк: введённый текст («6/1», «Спецодежда») не должен
  // попасть под правила вариантов.
  const rule = buildParagraphRule(form, showSalary);
  const withOptions = xml.replace(PARAGRAPH_RE, (paragraph) => {
    const text = paragraphText(paragraph);
    if (!text.trim()) return paragraph;
    return rule(text, paragraph) ?? paragraph;
  });
  const rowValues = buildRowValues(form);
  return withOptions.replace(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g, row => fillRow(row, rowValues));
}

let templateCache: Buffer | null = null;

const loadTemplate = async (): Promise<Buffer> => {
  if (!templateCache) templateCache = await fs.readFile(TEMPLATE_PATH);
  return templateCache;
};

export async function buildOnboardingDocx(form: IOnboardingDocxForm, showSalary: boolean): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await loadTemplate());
  const documentFile = zip.file(DOCUMENT_PART);
  if (!documentFile) throw new Error('В шаблоне бланка нет word/document.xml');
  const xml = await documentFile.async('string');
  zip.file(DOCUMENT_PART, fillOnboardingDocumentXml(xml, form, showSalary));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Имя файла: «Бланк приёма — Иванов И.И. — 15.12.2026.docx» (для Content-Disposition filename*). */
export const buildOnboardingDocxFileName = (form: Pick<IOnboardingDocxForm, 'employee_full_name' | 'start_date'>): string => {
  const name = shortName(form.employee_full_name).replace(/[\\/:*?"<>|]/g, '') || 'сотрудник';
  return `Бланк приёма — ${name} — ${formatRuDate(form.start_date)}.docx`;
};
