#!/usr/bin/env python
"""
Дополнение для программиста 1С: удержания по одному сотруднику (POST /api/public/v1/payroll/deductions/employee,
миграция 423). К «Дополнению: удержания — займ, исполнительный документ, третье лицо» (14.12.2026,
scripts/build-1c-deductions-addendum-docx.py). Коротко — только то, что сделать в 1С. Подробно — API_1C.md, раздел
«Удержания из 1С», п. 2а.

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-deductions-employee-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_удержания_по_сотруднику.docx"
Проверка примера тем же разбором, что у API (из корня репозитория):
    python scripts/build-1c-deductions-employee-addendum-docx.py --example | (cd fot-server && npx tsx -e "import(
      './src/services/payroll/payroll-1c-deductions.rules.ts').then(l => { const m = l.default ?? l; let s = '';
      process.stdin.on('data', d => { s += d; }).on('end', () => console.log(m.parseDeductionEmployeeMessage(JSON.parse(s)).errors)); })")
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

# Пример сообщения — один на документ и проверку: `--example` печатает его JSON (проверка разбором ФОТ, см. шапку).
EXAMPLE = {
    'organization_inn': '7736255508',
    'month': '2026-11',
    'version': 12,
    'employee': {'employee_id': 1544, 'id_all': '259802ec-0d5a-11ef-8b4a-005056a1b2c3', 'full_name': 'Иванов Иван Иванович'},
    'rows': [
        {'kind': 'loan_repayment', 'source': 'salary', 'amount': '25000.00'},
        {'kind': 'writ_deduction', 'source': 'bonus', 'amount': '5000.00'},
    ],
}
if sys.argv[1:] == ['--example']:
    print(json.dumps(EXAMPLE, ensure_ascii=False))
    sys.exit(0)
if len(sys.argv) != 2:
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-deductions-employee-addendum-docx.py <путь>')
TARGET = Path(sys.argv[1])

doc = Document()
for section in doc.sections:
    section.left_margin = section.right_margin = Cm(1.8)
    section.top_margin = section.bottom_margin = Cm(1.5)

normal = doc.styles['Normal']
normal.font.name = 'Calibri'
normal.font.size = Pt(10)
normal.paragraph_format.space_after = Pt(3)
heading = doc.styles['Heading 1']
heading.font.size = Pt(13)
heading.paragraph_format.space_before = Pt(8)
heading.paragraph_format.space_after = Pt(3)
title = doc.styles['Title']
title.font.size = Pt(18)
title.paragraph_format.space_after = Pt(4)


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
doc.add_heading('Дополнение для 1С: удержания по одному сотруднику', 0)
p('К «Дополнению: удержания — займ, исполнительный документ, третье лицо» от 14.12.2026. Новый метод — '
  '`POST /api/public/v1/payroll/deductions/employee`. Подробно — API_1C.md, раздел «Удержания из 1С», п. 2а. '
  'Версия от 17.12.2026.')

h(1, 'Что это')
p('Снимок месяца по организации остаётся как был. Если удержания **одного сотрудника** изменились (исправили займ, '
  'провели «Премию» с удержанием, сторно), достаточно прислать только его строки — у остальных сотрудников ничего '
  'не меняется.')
p('**Важно:** снимок месяца (`/payroll/deductions`) по-прежнему заменяет всех. Снимок с одним сотрудником снимет '
  'удержания остальных за месяц — для одного сотрудника есть новый метод.')

h(1, 'Сообщение (JSON)')
def compact_example() -> str:
    dump = lambda value: json.dumps(value, ensure_ascii=False)  # noqa: E731
    head = ', '.join(f'{dump(key)}: {dump(EXAMPLE[key])}' for key in ('organization_inn', 'month', 'version'))
    rows = [f'    {dump(row)}' for row in EXAMPLE['rows']]
    return ('{ ' + head + ',\n  "employee": ' + dump(EXAMPLE['employee']) + ',\n  "rows": [\n' + ',\n'.join(rows) + ' ] }')


code(compact_example())
table(['Поле', 'Значение'], [
    ['`organization_inn`, `month`', 'Как в снимке'],
    ['`version`', '**Одна нумерация со снимком месяца** этой организации и месяца: каждое новое сообщение — номер '
     'больше всех прежних. Подойдёт общий растущий счётчик'],
    ['`employee`', 'Один раз, сверху: `employee_id` — ID_FOT; без него — `id_all` (код физлица). `full_name` — для сверки'],
    ['`rows`', '**Все** строки сотрудника за организацию и месяц (все виды и документы), не только изменённая. '
     '`[]` — удержаний у сотрудника больше нет. Поля строк — как в снимке, без `employee`'],
], [3.8, 13.2])

h(1, 'Порядок и версии')
bullets([
    'Сначала снимок месяца (каждый месяц, даже пустой), потом сообщения по сотрудникам. Снимка ещё нет — '
    '`409 snapshot_required`: держать сообщение в очереди и повторять, **не выбрасывать**. Когда снимок придёт, ответ '
    'обычный: номер сообщения больше снимка — `replaced` (правка применится), меньше — `stale` (снимок уже новее).',
    'Повтор при сбое — то же тело с той же версией (`unchanged`). Меньший номер — `stale`, свежие данные не тронуты. '
    'Тот же номер с другим содержимым или номер снимка — `409 revision_conflict`.',
    'Снимок месяца, сформированный **раньше** сообщения по сотруднику, но пришедший позже, его строки не затрёт: в '
    'ответе снимка `kept_newer`, строки снимка по нему — `skip_reason: superseded`.',
    'Сотрудник, присланный раньше по ID_FOT, а теперь по коду физлица, — тот же: строки не удвоятся.',
    'Отправлять из той же очереди регламентным заданием; 200 — снять с очереди. `?dry_run=1` — проверка без записи.',
])

h(1, 'Ответ ФОТ')
bullets([
    'Как у снимка, по строкам сообщения: `action` (`replaced`, `unchanged`, `stale`), `lines` с `counted` и '
    '`skip_reason`, `unmatched`, `fot_duplicates`, `warnings`; плюс `employee_id` (сотрудник ФОТ, не найден — `null`) '
    'и `match_reason`.',
    'В ответе снимка месяца новое предупреждение `employees_dropped`: в прежних строках были сотрудники, которых нет '
    'в новом снимке, — их удержания сняты. Если хотели исправить одного — это новый метод.',
])
table(['Ошибка', 'Причина', 'Что делать'], [
    ['`409 snapshot_required`', 'Снимка организации за месяц ещё нет', 'Повторять, не выбрасывать'],
    ['`409 revision_conflict`', 'Номер занят (снимком или другим содержимым)', 'Новое сообщение — новый номер'],
    ['`409 busy`', 'Удержания организации за месяц сейчас принимаются', 'Повторить через `Retry-After` (5 с)'],
    ['`400` / `401` / `403` / `413`', 'Поля в `errors` / ключ / нет права / больше 5 000 строк или 2 МБ', 'Ошибка обмена / к администратору ФОТ'],
    ['`429`, `5xx`, сеть', 'Временная ошибка', 'Повторить то же тело с той же версией'],
], [4.2, 7.8, 5.0])

h(1, 'Что сделать')
steps([
    'Дождаться сообщения администратора ФОТ об обновлении сервера; право ключа то же («Разрешить приём удержаний из 1С»).',
    'Изменились удержания сотрудника в месяце — собрать сообщение со **всеми** его строками за организацию и месяц, '
    'номер взять из общего счётчика со снимками, положить в очередь.',
    'Проверить на одном сотруднике с `?dry_run=1`: `lines` совпадают с его расчётным листком.',
    'Включить в очередь.',
])

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
