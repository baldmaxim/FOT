import { type FC, useEffect, useMemo, useState } from 'react';
import { CheckSquare, Download, Square } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { SearchInput } from '../../components/ui/SearchInput';
import { SearchableSelect, type ISearchableSelectOption } from '../../components/ui/SearchableSelect';
import { timesheetFiredService, type IFiredInMonthEmployee } from '../../services/timesheetFiredService';
import { filterByFio } from '../../utils/fioSearch';

const MONTH_NAMES = ['', 'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

const EMPTY_LIST: IFiredInMonthEmployee[] = [];
const EMPTY_IDS: ReadonlySet<number> = new Set<number>();

/** Отмеченные уволенные месяца и выбранный отдел. Хранится на странице: при переключении вкладок не теряется. */
export interface IFiredSelection {
  month: string;
  ids: ReadonlySet<number>;
  /** '' — все отделы. */
  departmentId: string;
}

const collator = new Intl.Collator('ru');

/** 'YYYY-MM-DD' → 'дд.мм'. */
const formatDayMonth = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

/** Имя файла — как у сервера: все из одного отдела — его название в имени. */
const buildFileName = (rows: IFiredInMonthEmployee[], month: number, year: number): string => {
  const departmentIds = new Set(rows.map(row => row.department_id));
  const departmentName = departmentIds.size === 1 ? rows[0].department_name.trim() : '';
  const departmentPart = departmentName ? `_${departmentName}` : '';
  return `Единый_1С_уволенные${departmentPart}_${MONTH_NAMES[month]}_${year}.xlsx`.replace(/[/\\?%*:|"<>]/g, '_');
};

interface IMassTimesheetExportFiredTabProps {
  year: number;
  month: number;
  selection: IFiredSelection | null;
  onSelectionChange: (selection: IFiredSelection) => void;
}

/**
 * «Уволенные»: уволенные в месяце (с 01.09.2026 их нет в общем «Едином файле для 1С») и единый файл по
 * выбранным, и назначенные на увольнение в месяце («увольнение дд.мм»). Подрядных организаций в списке нет;
 * при открытии месяца отмечены все.
 */
export const MassTimesheetExportFiredTab: FC<IMassTimesheetExportFiredTabProps> = ({
  year,
  month,
  selection,
  onSelectionChange,
}) => {
  const monthStr = `${year}-${String(month).padStart(2, '0')}`;
  const [searchQuery, setSearchQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['timesheet-fired', monthStr],
    queryFn: () => timesheetFiredService.listFired(monthStr),
    staleTime: 30_000,
  });
  const employees = data ?? EMPTY_LIST;

  // Отметка по умолчанию — один раз на месяц: ни повторная загрузка, ни возврат на вкладку ручной выбор не сбрасывают.
  const isCurrentSelection = selection?.month === monthStr;
  const checkedIds = isCurrentSelection ? selection.ids : EMPTY_IDS;
  const departmentId = isCurrentSelection ? selection.departmentId : '';
  useEffect(() => {
    if (!data || isCurrentSelection) return;
    onSelectionChange({
      month: monthStr,
      ids: new Set(data.map(employee => employee.employee_id)),
      departmentId: '',
    });
  }, [data, isCurrentSelection, monthStr, onSelectionChange]);

  const updateChecked = (change: (next: Set<number>) => void) => {
    const next = new Set(checkedIds);
    change(next);
    onSelectionChange({ month: monthStr, ids: next, departmentId });
  };

  const changeDepartment = (nextDepartmentId: string) => {
    onSelectionChange({ month: monthStr, ids: checkedIds, departmentId: nextDepartmentId });
  };

  // Отделы — только те, где в месяце есть уволенные.
  const departmentOptions = useMemo((): ISearchableSelectOption[] => {
    const byId = new Map<string, { name: string; count: number }>();
    for (const employee of employees) {
      const entry = byId.get(employee.department_id);
      if (entry) entry.count += 1;
      else byId.set(employee.department_id, { name: employee.department_name, count: 1 });
    }
    return [...byId.entries()]
      .sort((a, b) => collator.compare(a[1].name, b[1].name))
      .map(([id, { name, count }]) => ({ value: id, label: `${name} (${count})` }));
  }, [employees]);

  const departmentEmployees = useMemo(
    () => (departmentId ? employees.filter(employee => employee.department_id === departmentId) : employees),
    [employees, departmentId],
  );

  const filteredEmployees = useMemo(
    () => filterByFio(departmentEmployees, employee => employee.full_name, searchQuery),
    [departmentEmployees, searchQuery],
  );

  // В счёт и в файл — отмеченные выбранного отдела (поиск по ФИО на счёт не влияет).
  const selectedRows = useMemo(
    () => departmentEmployees.filter(employee => checkedIds.has(employee.employee_id)),
    [departmentEmployees, checkedIds],
  );
  const selectedIds = useMemo(() => selectedRows.map(employee => employee.employee_id), [selectedRows]);

  const toggleEmployee = (id: number) => updateChecked(next => {
    if (next.has(id)) next.delete(id); else next.add(id);
  });

  const selectAll = () => updateChecked(next => {
    for (const employee of filteredEmployees) next.add(employee.employee_id);
  });

  const deselectAll = () => updateChecked(next => {
    for (const employee of filteredEmployees) next.delete(employee.employee_id);
  });

  const handleExport = async () => {
    if (selectedIds.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      const blob = await timesheetFiredService.exportFiredUnified({ month: monthStr, employee_ids: selectedIds });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildFileName(selectedRows, month, year);
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Fired unified export error:', err);
      setError('Ошибка единого экспорта уволенных для 1С. Попробуйте ещё раз.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <>
      <div className="mte-controls">
        <div className="mte-fired-filters">
          <div className="mte-fired-search">
            <SearchInput
              clearable
              value={searchQuery}
              onValueChange={setSearchQuery}
              placeholder="Поиск по ФИО..."
              aria-label="Поиск по ФИО"
            />
          </div>
          <div className="mte-fired-department">
            <SearchableSelect
              options={departmentOptions}
              value={departmentId}
              onChange={changeDepartment}
              allLabel="Все отделы"
              placeholder="Отдел..."
              ariaLabel="Отдел"
            />
          </div>
        </div>
        <div className="mte-bulk-actions">
          <button className="mte-link-btn" onClick={selectAll}>Выбрать всех</button>
          <button className="mte-link-btn" onClick={deselectAll}>Снять все</button>
          <span className="mte-selected-count">Выбрано {selectedIds.length}</span>
        </div>
      </div>

      <div className="mte-tree-container">
        {isLoading ? (
          <div className="mte-loading">Загрузка уволенных...</div>
        ) : isError ? (
          <div className="mte-empty">
            Не удалось загрузить уволенных.{' '}
            <button type="button" className="mte-link-btn" onClick={() => { void refetch(); }}>
              Повторить
            </button>
          </div>
        ) : filteredEmployees.length === 0 ? (
          <div className="mte-empty">
            {employees.length === 0 ? 'Уволенных в этом месяце нет' : 'Никого не найдено'}
          </div>
        ) : (
          filteredEmployees.map(employee => {
            const isChecked = checkedIds.has(employee.employee_id);
            const CheckIcon = isChecked ? CheckSquare : Square;
            return (
              <div
                key={employee.employee_id}
                className={`mte-tree-row mte-fired-row ${isChecked ? 'mte-tree-row--checked' : ''}`}
              >
                <button
                  type="button"
                  className="mte-tree-check"
                  onClick={() => toggleEmployee(employee.employee_id)}
                  aria-pressed={isChecked}
                  aria-label={`Выбрать: ${employee.full_name}`}
                >
                  <CheckIcon size={18} className={isChecked ? 'mte-check-active' : 'mte-check-inactive'} />
                </button>
                <span className="mte-tree-name mte-fired-name" onClick={() => toggleEmployee(employee.employee_id)}>
                  {employee.full_name}
                </span>
                <span className="mte-fired-meta">
                  <span className="mte-fired-dept">{employee.department_name}</span>
                  <span className="mte-fired-date">
                    {employee.status === 'planned' ? 'увольнение' : 'уволен'} {formatDayMonth(employee.dismissal_date)}
                  </span>
                </span>
              </div>
            );
          })
        )}
      </div>

      {exporting && (
        <div className="mte-progress">
          <div className="mte-spinner" />
          <span>Сборка единого файла для 1С ({selectedIds.length} сотр.)... Это может занять некоторое время</span>
        </div>
      )}

      {error && <div className="mte-error">{error}</div>}

      <div className="mte-footer">
        <button
          className="mte-export-btn mte-export-btn--secondary"
          onClick={() => { void handleExport(); }}
          disabled={exporting || selectedIds.length === 0}
          title="Один Excel-файл по выбранным уволенным: дни по дату увольнения, колонки «Отдел» и «Адрес объекта»"
        >
          <Download size={16} />
          {exporting ? 'Сборка единого файла…' : `Единый файл для 1С (${selectedIds.length})`}
        </button>
      </div>
    </>
  );
};
