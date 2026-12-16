#!/usr/bin/env python
"""
Дополнение для программиста 1С: ИНН сотрудника в теле табеля (identity.inn в GET /timesheets/{id}
и GET /dismissal-timesheets/{id}). Коротко — только то, что сделать в 1С; большую инструкцию не пересобираем.
Подробно — API_1C.md, раздел «Сопоставление сотрудников — реквизит ID_FOT»; контракт — docs/openapi-1c.yaml (EmployeeIdentity).

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-timesheet-inn-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_ИНН_в_табеле.docx"
"""
from __future__ import annotations

import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

if len(sys.argv) != 2:
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-timesheet-inn-addendum-docx.py <путь>')
TARGET = Path(sys.argv[1])

doc = Document()
for section in doc.sections:
    section.left_margin = section.right_margin = Cm(1.6)
    section.top_margin = section.bottom_margin = Cm(1.3)

normal = doc.styles['Normal']
normal.font.name = 'Calibri'
normal.font.size = Pt(10.5)
normal.paragraph_format.space_after = Pt(3)


# Оформление — как в scripts/build-zup3-1c-guide-docx.py (там хелперы не вынесены в модуль).
def shade(element, color: str) -> None:
    props = element.get_or_add_pPr() if hasattr(element, 'get_or_add_pPr') else element.get_or_add_tcPr()
    shd = OxmlElement('w:shd')
    shd.set(qn('w:val'), 'clear')
    shd.set(qn('w:color'), 'auto')
    shd.set(qn('w:fill'), color)
    props.append(shd)


def add_runs(par, text: str) -> None:
    """Текст с **жирным** и `кодом`."""
    parts: list[tuple[str, str]] = []
    buf, mode, i = '', 'plain', 0
    while i < len(text):
        if text.startswith('**', i):
            parts.append((mode, buf)); buf = ''
            mode = 'plain' if mode == 'bold' else 'bold'
            i += 2
            continue
        if text[i] == '`':
            parts.append((mode, buf)); buf = ''
            mode = 'plain' if mode == 'code' else 'code'
            i += 1
            continue
        buf += text[i]
        i += 1
    parts.append((mode, buf))
    for kind, chunk in parts:
        if not chunk:
            continue
        run = par.add_run(chunk)
        if kind == 'bold':
            run.bold = True
        elif kind == 'code':
            run.font.name = 'Consolas'
            run.font.size = Pt(10)
            run.font.color.rgb = RGBColor(0x8B, 0x1A, 0x1A)


def h(level: int, text: str) -> None:
    doc.add_heading(text.replace('`', ''), level=level)


def p(text: str) -> None:
    add_runs(doc.add_paragraph(), text)


def bullets(items: list[str]) -> None:
    for item in items:
        add_runs(doc.add_paragraph(style='List Bullet'), item)


def steps(items: list[str]) -> None:
    for number, item in enumerate(items, start=1):
        par = doc.add_paragraph()
        par.paragraph_format.left_indent = Cm(0.9)
        par.paragraph_format.first_line_indent = Cm(-0.6)
        add_runs(par, f'{number}. {item}')


def code(text: str) -> None:
    for line in text.strip('\n').split('\n'):
        par = doc.add_paragraph()
        par.paragraph_format.space_after = Pt(0)
        par.paragraph_format.line_spacing = 1.0
        shade(par._p, 'F2F2F2')
        run = par.add_run(line if line else ' ')
        run.font.name = 'Consolas'
        run.font.size = Pt(9)
    doc.add_paragraph().paragraph_format.space_after = Pt(2)


def table(header: list[str], rows: list[list[str]], widths: list[float]) -> None:
    tbl = doc.add_table(rows=1, cols=len(header))
    tbl.style = 'Table Grid'
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    for idx, title in enumerate(header):
        cell = tbl.rows[0].cells[idx]
        cell.text = ''
        cell.paragraphs[0].add_run(title).bold = True
        shade(cell._tc, 'D9E2F3')
    for row in rows:
        cells = tbl.add_row().cells
        for idx, value in enumerate(row):
            cells[idx].text = ''
            add_runs(cells[idx].paragraphs[0], value)
    tbl.autofit = False
    for row in tbl.rows:
        for idx, cell in enumerate(row.cells):
            cell.width = Cm(widths[idx])
            for par in cell.paragraphs:
                par.paragraph_format.space_after = Pt(0)
                for run in par.runs:
                    run.font.size = Pt(10)
    doc.add_paragraph().paragraph_format.space_after = Pt(2)


# ---------------------------------------------------------------- текст
doc.add_heading('1С: ИНН сотрудника в табеле', 0)
p('К инструкции «ЗУП3 ↔ ФОТ». Подробно — API_1C.md, раздел «Сопоставление сотрудников — реквизит ID_FOT», '
  'контракт — docs/openapi-1c.yaml (схема `EmployeeIdentity`). Версия от 16.12.2026.')

h(1, 'Что это')
p('В теле табеля отдела `GET /timesheets/{id}` и табеля уволенного `GET /dismissal-timesheets/{id}` у каждого '
  'сотрудника в блоке `identity` появилось поле `inn` — ИНН сотрудника (физлица) из карточки ФОТ. Остальные поля '
  'и методы не менялись.')
code("""
"identity": {
  "employee_id": 2617,
  "sigur_employee_id": 142749,
  "tab_number": "01476",
  "full_name": "Иванов Иван Иванович",
  "inn": "500100732259"
}
""")

h(1, 'Значения')
table(['inn', 'Что значит'], [
    ['12 цифр, строка', 'ИНН из карточки ФОТ, контрольные разряды проверены'],
    ['`null`', 'ИНН в ФОТ не заполнен или не проходит проверку контрольных разрядов. На 16.12.2026 ИНН заполнен у 95% '
     'сотрудников, которые идут в 1С'],
], [4.0, 13.8])
bullets([
    '**Не ключ.** Сотрудника по-прежнему искать только по `identity.employee_id` (реквизит `ID_FOT`): у части '
    'сотрудников ИНН нет.',
    '**Берётся из карточки в момент запроса** и в `content_hash` не входит. Если в ФОТ исправят ИНН, новой '
    'редакции не будет. `revision`, `content_hash`, `state` и ACK работают как раньше, уже загруженные табели '
    'перезабирать не нужно.',
    'Поле появится после обновления сервера ФОТ. До этого `inn` в ответе нет — обработка должна это пережить.',
])

h(1, 'Что сделать')
p('При загрузке табеля читать `identity.inn`; отсутствие поля и `null` — не ошибка.')

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
