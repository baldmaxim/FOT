import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

import type { IEmployeePayslipReady } from '../services/employeePayslipService';
import { buildPayslipDocument, type IPayslipDocumentRow } from './payslipDocument';

export interface IPayslipPdfFonts {
  regular: ArrayBuffer | Uint8Array;
  bold: ArrayBuffer | Uint8Array;
}

// A4 в пунктах; поля 48 pt (~17 мм).
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const AMOUNT_WIDTH = 110;
const LABEL_WIDTH = CONTENT_WIDTH - AMOUNT_WIDTH - 12;

const TEXT = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.42, 0.42, 0.46);
const LINE = rgb(0.82, 0.82, 0.85);

// Пробелы-разделители тысяч (U+00A0, U+202F) из toLocaleString — обычным пробелом: узкого нет в шрифте.
const plain = (text: string): string => text.replace(/[\u00a0\u202f]/g, ' ');

/** Строка в ширину: переносы по словам, слово длиннее строки — как есть. */
const wrap = (text: string, font: PDFFont, size: number, width: number): string[] => {
  const words = plain(text).split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (current && font.widthOfTextAtSize(next, size) > width) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines;
};

/**
 * Расчётный лист в PDF (A4, одна колонка): то же, что на экране ЛК — шапка, «Начислено» с расшифровкой, «Удержано»,
 * «Итого», «Выплачено» с датами. Шрифт с кириллицей передаётся снаружи (в PDF — только нужные знаки).
 */
export const buildPayslipPdf = async (payslip: IEmployeePayslipReady, fonts: IPayslipPdfFonts): Promise<Uint8Array> => {
  const doc = buildPayslipDocument(payslip);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(doc.fileName);
  pdf.setLanguage('ru-RU');
  const regular = await pdf.embedFont(fonts.regular, { subset: true });
  const bold = await pdf.embedFont(fonts.bold, { subset: true });

  let page: PDFPage = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;
  const ensure = (height: number) => {
    if (y - height >= MARGIN) return;
    page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    y = PAGE_HEIGHT - MARGIN;
  };
  const text = (value: string, x: number, size: number, font: PDFFont, color = TEXT) => {
    page.drawText(plain(value), { x, y: y - size, size, font, color });
  };
  const rule = (gap = 6) => {
    ensure(gap * 2);
    y -= gap;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.6, color: LINE });
    y -= gap;
  };
  const paragraph = (value: string, size: number, font: PDFFont, color = TEXT, after = 4) => {
    for (const line of wrap(value, font, size, CONTENT_WIDTH)) {
      ensure(size + 3);
      text(line, MARGIN, size, font, color);
      y -= size + 3;
    }
    y -= after;
  };
  const row = ({ label, notes, amount }: IPayslipDocumentRow, font: PDFFont) => {
    const labelLines = wrap(label, font, 10.5, LABEL_WIDTH);
    const noteLines = notes.flatMap(note => wrap(note, regular, 8.5, LABEL_WIDTH));
    ensure(labelLines.length * 14 + noteLines.length * 11 + 4);
    const amountText = plain(amount);
    page.drawText(amountText, {
      x: PAGE_WIDTH - MARGIN - font.widthOfTextAtSize(amountText, 10.5), y: y - 10.5, size: 10.5, font, color: TEXT,
    });
    for (const line of labelLines) {
      text(line, MARGIN, 10.5, font);
      y -= 14;
    }
    for (const line of noteLines) {
      text(line, MARGIN, 8.5, regular, MUTED);
      y -= 11;
    }
    y -= 4;
  };

  paragraph(doc.title, 15, bold, TEXT, 6);
  paragraph(doc.name, 12.5, bold, TEXT, 0);
  if (doc.position) paragraph(doc.position, 10, regular, MUTED, 0);
  if (doc.schedules) paragraph(doc.schedules, 9, regular, MUTED, 0);
  rule(8);

  for (const section of doc.sections) {
    if (section.title) paragraph(section.title, 11.5, bold, TEXT, 2);
    if (section.meta) paragraph(section.meta, 9, regular, MUTED, 2);
    for (const item of section.rows) row(item, regular);
    if (section.total) row(section.total, bold);
    rule(6);
  }

  return pdf.save();
};

/** Шрифт Liberation Sans (SIL OFL, public/fonts) — по клику, у HTTP-кеша браузера. */
const loadFonts = async (): Promise<IPayslipPdfFonts> => {
  const load = async (file: string) => {
    const res = await fetch(`${import.meta.env.BASE_URL}fonts/${file}`);
    if (!res.ok) throw new Error(`Шрифт ${file}: HTTP ${res.status}`);
    return res.arrayBuffer();
  };
  const [regular, bold] = await Promise.all([load('LiberationSans-Regular.ttf'), load('LiberationSans-Bold.ttf')]);
  return { regular, bold };
};

/** Скачать расчётный лист PDF: «Расчётный лист Есенов М.Н. 2026-10.pdf». */
export const downloadPayslipPdf = async (payslip: IEmployeePayslipReady): Promise<void> => {
  const bytes = await buildPayslipPdf(payslip, await loadFonts());
  const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${buildPayslipDocument(payslip).fileName}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Сразу отзывать нельзя: Safari ещё читает файл.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};
