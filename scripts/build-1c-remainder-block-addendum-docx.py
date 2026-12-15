#!/usr/bin/env python
"""
Дополнение для программиста 1С: «Блокировка премии» (миграция 420, причина payment_blocked в GET
/api/public/v1/payroll/remainder). Коротко — только то, что сделать в 1С; большую инструкцию
(scripts/build-zup3-1c-guide-docx.py) не пересобираем. Подробно — API_1C.md, раздел «Остаток к выплате».

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-remainder-block-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_блокировка_премии.docx"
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
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-remainder-block-addendum-docx.py <путь>')
TARGET = Path(sys.argv[1])

doc = Document()
for section in doc.sections:
    section.left_margin = section.right_margin = Cm(2)
    section.top_margin = section.bottom_margin = Cm(1.8)

normal = doc.styles['Normal']
normal.font.name = 'Calibri'
normal.font.size = Pt(11)
normal.paragraph_format.space_after = Pt(4)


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
doc.add_heading('Дополнение для 1С: блокировка премии', 0)
p('К инструкции «ЗУП3 ↔ ФОТ» и «Дополнению: Остаток к выплате». Методы те же — `GET /api/public/v1/payroll/remainder` '
  'и `POST /api/public/v1/payroll/remainder/ack`; новых тегов и методов нет. Подробно — API_1C.md, раздел «Остаток к '
  'выплате». Версия от 15.12.2026.')

h(1, 'Что это')
p('Бухгалтер ФОТ может заблокировать выплату «Остатка к выплате» сотруднику на месяцы («Блокировка премии»). Тогда '
  'положительный остаток в ответе не приходит, даже если сотрудник отправлен «К выплате»: `ready: false`, '
  '`remainder: null`, причина `payment_blocked`. Расчёт в ФОТ не меняется, ведомости из 1С ФОТ принимает как раньше. '
  '`0.00` и минус приходят как раньше.')
table(['Код', 'Что значит', 'Что делать 1С'], [
    ['`payment_blocked`', 'Выплата остатка сотруднику за этот месяц заблокирована в ФОТ', 'Не брать в «Премии», ждать снятия'],
], [3.6, 8.4, 5.0])
code('''
{ "employee_id": 1544, "month": "2026-12", "ready": false,
  "reasons": ["payment_blocked"], "remainder": null,
  "content_hash": "…64 hex…", "export_state": "not_ready", "last_export": null }
''')

h(1, 'Если 1С уже взяла остаток')
bullets([
    'Подтверждение (`ack`) отправлено до блокировки и суммы в ФОТ не менялись — строка приходит как взятая: '
    '`export_state: "exported"`, тот же `remainder` и `last_export.doc_guid`. Ведомость проводить как обычно.',
    'Ведомость записана до блокировки, а подтверждение пришло после — ФОТ его принимает, только если `remainder` и '
    '`content_hash` те же, что были в GET. Иначе — отказ `changed` с `remainder: null` и `reasons: ["payment_blocked"]`: '
    'строку убрать из ведомости.',
    'После подтверждения суммы изменились — `export_state: "changed"`, `remainder: null`: строку убрать из ведомости, '
    'не исправлять (новой суммы для выплаты нет).',
    'Блокировку сняли — строка снова `ready`, если сотрудник отправлен «К выплате».',
])

h(1, 'Что сделать')
steps([
    'Добавить код `payment_blocked` в список причин обработки (текст: «Премия заблокирована в ФОТ — не платить»).',
    'Ничего больше не менять: в «Премии» и так берутся только строки `export_state: "ready"`, а контрольный GET перед '
    'проведением (п. 5 порядка) покажет `changed` у строки, которую надо убрать.',
    'Дождаться сообщения администратора ФОТ, что сервер обновлён: до этого причина не приходит.',
])

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
