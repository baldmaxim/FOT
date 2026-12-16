#!/usr/bin/env python
"""
Дополнение для программиста 1С: табели уволенных по API (GET /api/public/v1/dismissal-timesheets, миграция 415).
Коротко — только то, что сделать в 1С; большую инструкцию (scripts/build-zup3-1c-guide-docx.py) не пересобираем.
Подробно — API_1C.md, раздел «Табели уволенных — по кнопке кадров ФОТ»; контракт — docs/openapi-1c.yaml.

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-dismissal-timesheets-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_табели_уволенных.docx"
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
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-dismissal-timesheets-addendum-docx.py <путь>')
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
doc.add_heading('1С: табели уволенных по API', 0)
p('К инструкции «ЗУП3 ↔ ФОТ». Новые методы — `/api/public/v1/dismissal-timesheets`. Подробно — API_1C.md, раздел '
  '«Табели уволенных — по кнопке кадров ФОТ», контракт — docs/openapi-1c.yaml. Версия от 15.12.2026.')

h(1, 'Что это')
p('С сентября 2026 уволенный в месяце не входит в табели отделов (`/timesheets`), его дни шли в 1С «Единым '
  'файлом». Теперь кадры ФОТ отмечают уволенных («Табель» → «Уволенные») и нажимают «Отправить в 1С», а 1С '
  'забирает табели своим заданием — тем же ключом и в том же формате, что `/timesheets`.')
p('Единица обмена — **табель уволенного**: сотрудник × месяц увольнения, дни с 1-го числа по дату увольнения. '
  '`dismissal_id` не меняется между редакциями. Кадры исправили и отправили заново — следующая `revision`.')

h(1, 'Методы')
table(['Метод', 'Что делает'], [
    ['`GET /dismissal-timesheets?needs_export=true`', 'Что забрать: `not_exported` и `stale`, за любой месяц. '
     'Постранично: `limit` до 500, `cursor` из `next_cursor`'],
    ['`GET /dismissal-timesheets/{dismissal_id}`', 'Тело последней редакции; `?revision=N` — конкретной'],
    ['`GET /dismissal-timesheets/{dismissal_id}/objects?revision=N`', 'Часы по объектам той же редакции'],
    ['`POST /dismissal-timesheets/{dismissal_id}/ack`', '`{ "revision": N, "content_hash": "…", "document_ref": "…" }` '
     '— только после проведения'],
], [7.6, 10.2])

h(1, 'Отличия от табеля отдела')
table(['Поле', 'Что это'], [
    ['`scope.kind = "dismissal"`', 'Табель уволенного; `scope.department_id` — отдел на дату увольнения'],
    ['`organization.code`', '`su10` или `sm` — организация документа'],
    ['`employees`', 'Ровно один сотрудник, формат как у `/timesheets` (`identity.employee_id` = ID_FOT)'],
    ['`dismissal.active`', '`false` — восстановлен той же датой, увольнения не было (см. ниже)'],
    ['`department_periods`', 'Отделы сотрудника по датам месяца, если переводили'],
    ['`depends_on`', 'Табели отделов, из которых ФОТ убрала его дни: `approval_id`, `to_revision`'],
    ['`previous_file_export`', 'Табель уже уходил в 1С «Единым файлом»: `{ exported_at, file_name }`'],
], [4.4, 13.4])
p('**Часы — как в `/timesheets`.** У отпуска, больничного, «за свой счёт» и неявки в `hours` лежит норма графика, '
  'а не отработанное время; отработанным считать только `work`, `manual`, `remote`. Сотрудник с '
  '`zero_activity: true` в документ не переносится, но ACK отправить нужно (без `document_ref`).')

h(1, 'Задание обмена')
p('Одно задание раз в 5–10 минут, в одной базе:')
steps([
    'Табели отделов: `GET /timesheets?needs_export=true`, как сейчас.',
    'Табели уволенных: `GET /dismissal-timesheets?needs_export=true` до `next_cursor = null`.',
    'По каждому: тело и `/objects` **одной** `revision`. Если `depends_on` не пуст — документ табеля отдела '
    '`approval_id` в 1С должен быть загружен с редакцией не ниже `to_revision` (иначе загрузить его через '
    '`GET /timesheets/{approval_id}`). Без этого дни сотрудника окажутся в 1С дважды.',
    'Найти документ по `dismissal_id`: нет — создать; та же `revision` и `content_hash` — только ACK (прошлый '
    'мог потеряться); `revision` больше — **заменить** документ, второй не создавать. Если расчёт при увольнении '
    'уже сделан — перерасчёт.',
    '`previous_file_export` не пуст — найти документ, загруженный файлом, и заменить его.',
    'Провести и только потом `POST …/ack`. Хранить в документе `dismissal_id`, `revision`, `content_hash`, '
    '`objects_content_hash`.',
])
p('**`dismissal.active: false`** — сотрудника восстановили той же датой. Дни остаются в этом документе, табель '
  'отдела их не возьмёт; приказ об увольнении кадры отменяют в ЗУП сами.')

h(1, 'Ошибки')
table(['Ответ', 'Причина', 'Что делать'], [
    ['`403 FORBIDDEN`', 'Нет права на табели уволенных или на ACK', 'К администратору ФОТ'],
    ['`404 REVISION_NOT_FOUND`', 'Нет такой `revision`', 'Перечитать без `revision`'],
    ['`409 REVISION_MISMATCH`', 'Кадры отправили правку, пока 1С загружала; в ответе `current_revision`',
     'Перечитать, заменить документ, подтвердить новую'],
    ['`409 CONTENT_HASH_MISMATCH`', 'Передан хэш не той редакции', 'Перечитать'],
    ['`429`, `5xx`', 'Лимит запросов, сбой', 'Повторить в следующем цикле'],
], [5.0, 7.6, 5.2])

h(1, 'Что сделать')
steps([
    'Сделать задание обмена в **рабочей базе**. Администратор ФОТ включает право «Разрешить табели уволенных» '
    'ключу 1С; без права методы отвечают `403`.',
    'Первая проверка — на **одном уволенном**: кадры ФОТ отправляют, 1С загружает и подтверждает (ACK). Проверить: '
    'каждый день сотрудника в 1С ровно один раз, расчёт при увольнении сходится с табелем ФОТ. Сравнить документ по '
    'API с «Единым файлом»: в файле часы округлены и ограничены нормой, у неявок — 0 и код; по API — часы как в '
    '`/timesheets`, у отпуска и «за свой счёт» норма графика со статусом.',
    'Что-то не так — сообщить администратору ФОТ: документ удаляют в 1С, табель — в ФОТ, после исправления '
    'отправляют заново. Всё верно — дальше в обычном порядке.',
])

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
