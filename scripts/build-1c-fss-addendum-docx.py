#!/usr/bin/env python
"""
Дополнение для программиста 1С: реестры прямых выплат ФСС (POST /api/public/v1/payroll/fss, миграция 411).
Коротко — только то, что сделать в 1С; большую инструкцию (scripts/build-zup3-1c-guide-docx.py) не пересобираем
(решение пользователя 14.12.2026: программисту 1С не перечитывать весь документ). Подробно — API_1C.md, раздел
«Реестры прямых выплат ФСС».

Запуск (из корня репозитория, нужен python-docx):
    python scripts/build-1c-fss-addendum-docx.py "temp/pz/декабрь/Дополнение_1С_реестры_ФСС.docx"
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
    sys.exit('Нужен путь к файлу .docx: python scripts/build-1c-fss-addendum-docx.py <путь>')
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
doc.add_heading('Дополнение для 1С: реестры прямых выплат ФСС', 0)
p('К инструкции «ЗУП3 ↔ ФОТ». Новый метод — `POST /api/public/v1/payroll/fss`. Подробно — API_1C.md, раздел '
  '«Реестры прямых выплат ФСС». Версия от 14.12.2026.')

h(1, 'Что это')
p('Реестр «Прямые выплаты ФСС» (больничный с 4-го дня, который СФР платит сотруднику сам) отправляется в ФОТ тем же '
  'XML, что сейчас делает обработка «Выгрузить в "УБ" реестр "Прямые выплаты ФСС"». В ФОТ реестр попадает в '
  'справочник в том виде, что в ЗУП. Зарплату он сам по себе не уменьшает: какие строки вычесть, отмечает бухгалтер '
  'ФОТ. 1С эти отметки не передаёт и не меняет.')

h(1, 'Четыре тега в XML реестра')
table(['Тег', 'Куда', 'Значение'], [
    ['`Док_Версия`', 'в корень реестра', 'Номер изменения: при каждой записи, проведении, пометке и снятии пометки '
     '**больше прежнего**. Без него ФОТ примет реестр только на проверку'],
    ['`ID_FOT`', 'в `<ФизЛицо>` строки `<РеестрФСС>`', 'ID_FOT сотрудника — как в ведомостях'],
    ['`Док_ПометкаУдаления`', 'в корень реестра', '`true` — помечен на удаление, иначе `false` '
     '(`XMLСтрока(Документ.ПометкаУдаления)`)'],
    ['`Док_Проведен`', 'в корень реестра', '`true` — проведён, иначе `false` (`XMLСтрока(Документ.Проведен)`)'],
], [3.6, 4.4, 9.0])
code('''
<зп_документы_31>
  <имя>РеестрПрямыхВыплатФСС_из_ЗУП_Предст_31_В_ЗУП_УПР</имя>
  <имя_док>Выгрузить_в_уб_ПрямыхВыплатФСС</имя_док>
  <организация_инн>7736255508</организация_инн>
  <Док_Гуид>8a2d5c10-cf3e-11f1-8598-00505686eaee</Док_Гуид>
  <Док_Версия>3</Док_Версия>
  <Док_Номер>000000072</Док_Номер>
  <Док_Дата><Год>2026</Год><Мес>11</Мес><День>30</День></Док_Дата>
  <ПериодРегистрации><Год>2026</Год><Мес>11</Мес><День>1</День></ПериодРегистрации>
  <Док_ПометкаУдаления>false</Док_ПометкаУдаления>
  <Док_Проведен>true</Док_Проведен>
  <РеестрыФСС>
    <РеестрФСС>
      <ФизЛицо><наименование>Иванов Иван Иванович</наименование><ID_FOT>1544</ID_FOT></ФизЛицо>
      <Сумма_Всего_ФСС>8910.60</Сумма_Всего_ФСС>
      <Сумма_НДФЛ_ФСС>1158.00</Сумма_НДФЛ_ФСС>
      <Сумма_Всего_БезНДФЛ_ФСС>7752.60</Сумма_Всего_БезНДФЛ_ФСС>
      … остальное — как сейчас …
    </РеестрФСС>
  </РеестрыФСС>
</зп_документы_31>
''')
p('Остальные теги — как выгружает обработка сейчас.')

h(1, 'Как отправлять')
bullets([
    'Один реестр в запросе, до 10 МБ, заголовок `Content-Type: application/xml; charset=utf-8`.',
    'Очередь — как у ведомостей: при записи, проведении, отмене проведения, установке и снятии пометки — в очередь '
    'и `Док_Версия` + 1. Ответ 200 — убрать из очереди.',
    'Удалили объект — отдельного метода отмены у реестров нет. До удаления сохранить в очереди шапку и следующую '
    'версию и отправить XML из одной шапки (без `<РеестрыФСС>`):',
])
code('''
<зп_документы_31>
  <имя>РеестрПрямыхВыплатФСС_из_ЗУП_Предст_31_В_ЗУП_УПР</имя>
  <имя_док>Выгрузить_в_уб_ПрямыхВыплатФСС</имя_док>
  <организация_инн>7736255508</организация_инн>
  <Док_Гуид>8a2d5c10-cf3e-11f1-8598-00505686eaee</Док_Гуид>
  <Док_Версия>4</Док_Версия>
  <Док_Номер>000000072</Док_Номер>
  <Док_Дата><Год>2026</Год><Мес>11</Мес><День>30</День></Док_Дата>
  <ПериодРегистрации><Год>2026</Год><Мес>11</Мес><День>1</День></ПериодРегистрации>
  <Док_ПометкаУдаления>true</Док_ПометкаУдаления>
</зп_документы_31>
''')
bullets([
    'Проверка без записи — `?dry_run=1`: ФОТ проверит и покажет ответ, но ничего не сохранит.',
])

h(1, 'Ответ ФОТ')
p('Ответ — один объект `registry`: `action`, `total` (сумма «к выплате»), `lines`, `unmatched` (строки без '
  'сотрудника), `warnings`. Все `action` ниже — успех, запись очереди снимается:')
bullets([
    '`new` — принят впервые; `replace` — реестр изменился; `unchanged` — то же содержимое (повтор или версия выше без '
    'изменений); `stale` — пришла более старая версия, ничего не изменено.',
    '`cancelled` — пометка удаления или не проведён: реестр в ФОТ не действует. `found: false` — реестра в ФОТ не было, '
    'записана только отметка. `restore` — пометку сняли или провели снова (версия больше): реестр снова действует.',
    '`adopted` — реестр уже был в ФОТ из файла (сентябрь, 000000070), теперь он из 1С.',
    '`unmatched` и `warnings` записать в журнал обмена и показать бухгалтеру.',
])
table(['Ошибка', 'Причина', 'Что делать'], [
    ['`400 invalid_xml`', 'XML не разобран: тег, сумма, дата, ИНН, нет строк; текст — в `error`', 'В ошибки обмена'],
    ['`400 version_required`', 'Нет `Док_Версия`', 'Добавить тег'],
    ['`409 revision_conflict`', 'Та же версия, но другое содержимое', 'Увеличивать версию при каждом изменении'],
    ['`409 duplicate_conflict`', 'Номер и дата — у другого реестра в ФОТ', 'Показать бухгалтеру'],
    ['`409 busy`', 'Реестр сейчас принимается или правится в ФОТ', 'Повторить через `Retry-After` (5 с)'],
    ['`401` / `403`', 'Ключ неверен / у ключа нет права на реестры ФСС', 'К администратору ФОТ'],
    ['`413` / `415`', 'Тело больше 10 МБ / не XML', 'Проверить тело и заголовок'],
], [4.2, 7.8, 5.0])

h(1, 'Что сделать')
steps([
    'Дождаться сообщения администратора ФОТ: сервер обновлён и у ключа включено право «Разрешить приём реестров '
    'прямых выплат ФСС из 1С». До этого новые теги дают `400`, без права — `403`.',
    'Добавить четыре тега в выгрузку реестра.',
    'Очередь и отправка — как у ведомостей: функция `ОтправитьВедомостиВФОТ` с путём `/api/public/v1/payroll/fss`.',
    'Реестр ноября 000000072 отправить с `?dry_run=1` и сверить `total` и строки с реестром в ЗУП.',
    'Включить очередь и отправить реестры за октябрь 2026 и позже. Сентябрьский 000000070 уже есть в ФОТ из файла: '
    'его можно не отправлять, а если придёт — ФОТ примет его как `adopted`.',
])

TARGET.parent.mkdir(parents=True, exist_ok=True)
doc.save(TARGET)
print(TARGET)
