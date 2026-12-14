#!/usr/bin/env python
"""
Дополнение для программиста 1С: удержания из зарплаты — займ, исполнительный документ, третье лицо, банковские
издержки (POST /api/public/v1/payroll/deductions, миграция 413). Коротко — только то, что сделать в 1С; большую
инструкцию (scripts/build-zup3-1c-guide-docx.py) не пересобираем. Подробно — API_1C.md, раздел «Удержания из 1С».

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-deductions-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_удержания_займ_ИД_третье_лицо.docx"
Проверка примера тем же разбором, что у API (из корня репозитория):
    python scripts/build-1c-deductions-addendum-docx.py --example | (cd fot-server && npx tsx -e "import(
      './src/services/payroll/payroll-1c-deductions.rules.ts').then(l => { const m = l.default ?? l; let s = '';
      process.stdin.on('data', d => { s += d; }).on('end', () => console.log(m.parseDeductionSnapshot(JSON.parse(s)).errors)); })")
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

# Пример снимка — один на документ и проверку: `--example` печатает его JSON (проверка разбором ФОТ, см. шапку).
EXAMPLE = {
    'organization_inn': '7736255508',
    'month': '2026-11',
    'version': 5,
    'rows': [
        {'employee': {'employee_id': 1544, 'id_all': '259802ec-0d5a-11ef-8b4a-005056a1b2c3', 'full_name': 'Иванов Иван Иванович'},
         'kind': 'loan_repayment', 'source': 'salary', 'amount': '30000.00'},
        {'employee': {'employee_id': 1600, 'id_all': None, 'full_name': 'Петров Пётр Петрович'},
         'kind': 'writ_deduction', 'source': 'salary', 'amount': '10875.00'},
        {'employee': {'employee_id': 1702, 'id_all': None, 'full_name': 'Сидоров Сидор Сидорович'},
         'kind': 'third_party', 'source': 'bonus', 'amount': '27684.20'},
    ],
}
if sys.argv[1:] == ['--example']:
    print(json.dumps(EXAMPLE, ensure_ascii=False))
    sys.exit(0)
if len(sys.argv) != 2:
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-deductions-addendum-docx.py <путь>')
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
doc.add_heading('Дополнение для 1С: удержания — займ, исполнительный документ, третье лицо', 0)
p('К инструкции «ЗУП3 ↔ ФОТ». Новый метод — `POST /api/public/v1/payroll/deductions`. Подробно — API_1C.md, раздел '
  '«Удержания из 1С». Версия от 14.12.2026.')

h(1, 'Что это')
p('1С удерживает из зарплаты погашение займа, удержание по исполнительному документу (в т. ч. алименты), удержание в '
  'пользу третьего лица и банковские издержки по исполнительным документам — на карту приходит меньше. ФОТ этих '
  'удержаний не знает, и «Остаток к выплате» вернул бы их сотруднику в «Премии». Теперь 1С присылает **снимок '
  'удержаний месяца по организации**, и с месяца начисления **ноябрь 2026** ФОТ сам вычитает их из остатка. '
  'Бухгалтер ФОТ ничего не отмечает. Сентябрь и октябрь 2026 можно прислать — ФОТ их только покажет.')

h(1, 'Снимок (JSON)')
def compact_example() -> str:
    """Снимок для документа: строка `rows` — две строки текста."""
    dump = lambda value: json.dumps(value, ensure_ascii=False)  # noqa: E731
    head = ', '.join(f'{dump(key)}: {dump(EXAMPLE[key])}' for key in ('organization_inn', 'month', 'version'))
    rows = [f'    {{ "employee": {dump(row["employee"])},\n'
            f'      "kind": {dump(row["kind"])}, "source": {dump(row["source"])}, "amount": {dump(row["amount"])} }}'
            for row in EXAMPLE['rows']]
    return '{ ' + head + ',\n  "rows": [\n' + ',\n'.join(rows) + ' ] }'


code(compact_example())
table(['Поле', 'Значение'], [
    ['`organization_inn`', '`7736255508` (СУ-10) или `7705794997` (СМ)'],
    ['`month`', 'Месяц начисления, к которому относится удержание (ПериодРегистрации), `ГГГГ-ММ`'],
    ['`version`', 'Целое от 1, **больше прежнего** при каждом новом формировании снимка (ниже)'],
    ['`rows`', 'Все строки четырёх видов за организацию и месяц; `[]` — удержаний нет'],
    ['`employee`', '`employee_id` — ID_FOT; без него — `id_all` (код физлица); нужен хотя бы один. `full_name` — для сверки'],
    ['`kind`', '`loan_repayment` — займ; `writ_deduction` — исполнительный документ, алименты; `third_party` — третье '
     'лицо; `bank_fees` — банковские издержки по исполнительным документам'],
    ['`amount`', 'Строкой, ровно 2 знака после точки: `"30000.00"`; минус — сторно; до 10 000 000,00'],
], [3.2, 13.8])
table(['source', 'Документ 1С, которым удержано', 'В остаток'], [
    ['`salary`', 'Начисление зарплаты, первая половина месяца', 'вычитается'],
    ['`bonus`', 'Премия, в т. ч. выплата остатка ФОТ', 'вычитается'],
    ['`dismissal`', 'Увольнение', 'вычитается'],
    ['`vacation`, `sick_leave`', 'Отпуск, больничный', 'нет — уже в ведомости'],
    ['`other`', 'Прочие', 'нет, остаток сотрудника не отдаётся, пока не указан документ'],
], [3.6, 8.4, 5.0])

h(1, 'Снимок за каждый месяц, версия и очередь')
bullets([
    'Снимок — **все** строки за организацию и месяц. Новый целиком заменяет прежний: повтор суммы не удваивает.',
    'С ноября 2026 — снимок по каждой организации **за каждый месяц, даже пустой** (`"rows": []`). Нет снимка — '
    'остаток её сотрудников за месяц не отдаётся.',
    'Удержания месяца изменились (провели документ с удержанием, сторно, исправление) — сформировать снимок месяца '
    'заново. **Версия назначается при формировании и хранится в очереди вместе с телом**; повтор при сбое — то же '
    'тело и та же версия.',
    'Отправлять из очереди регламентным заданием, не из проведения документа (как увольнения). 200 — снять с очереди. '
    '`?dry_run=1` — проверка без записи.',
])

h(1, '«Премия» с удержанием — к п. 4 «Остатка к выплате»')
steps([
    'GET остатка → `ready`; ведомость «Премии» записать, не проводя → ack — как сейчас.',
    'GET → у всех строк ведомости `exported`.',
    'Провести «Премию»; если 1С удержала из неё — новый снимок месяца со строкой `"source": "bonus"`. После него '
    'строка остатка — `changed`: **это ожидаемо**, ведомость не исправлять.',
    'Провести ведомость → `POST /payroll/payouts`.',
    'GET → `paid` (остаток 0,00). Следующий расчёт премий — только после этого.',
])

h(1, 'Ответ ФОТ')
bullets([
    '`action`: `new`, `replaced`, `unchanged` (повтор), `stale` (старая версия, свежие данные не тронуты) — все успех. '
    '`lines` — по строкам `counted` (вычтена ли) и `skip_reason`, `warnings` — в журнал обмена.',
    '`unmatched` — сотрудник не найден или код физлица не тот: исправить ID_FOT, снимок — новой версией. '
    '`fot_duplicates` — то же удержание внесено в ФОТ вручную: передать бухгалтеру ФОТ, иначе остаток не отдаётся.',
])
table(['Ошибка', 'Причина', 'Что делать'], [
    ['`400 invalid_body`', 'Неверные поля — в `errors` с путём (`rows[0].amount`)', 'В ошибки обмена'],
    ['`409 revision_conflict`', 'Та же версия, но другое содержимое', 'Новый снимок — новая версия'],
    ['`409 busy`', 'Снимок этой организации за месяц сейчас принимается', 'Повторить через `Retry-After` (5 с)'],
    ['`401` / `403` / `413`', 'Ключ неверен / нет права / больше 5 000 строк или 2 МБ', 'К администратору ФОТ / проверить тело'],
    ['`429`, `5xx`, сеть', 'Временная ошибка', 'Повторить то же тело с той же версией'],
], [4.2, 7.8, 5.0])

h(1, 'Что сделать')
steps([
    'Дождаться сообщения администратора ФОТ: сервер обновлён и у ключа включено право «Разрешить приём удержаний '
    'из 1С». Без права — `403`.',
    'Собрать снимок из удержаний четырёх видов в документах начисления месяца; `kind` и `source` — по таблицам выше.',
    'Ноябрь 2026 по каждой организации отправить с `?dry_run=1`: сверить `lines` с расчётными листками, '
    '`fot_duplicates` передать бухгалтеру ФОТ.',
    'Отправить снимки с записью за каждый месяц с ноября 2026, затем включить очередь.',
])

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
