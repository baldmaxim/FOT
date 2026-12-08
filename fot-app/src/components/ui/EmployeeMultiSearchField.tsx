import { useState, type ReactElement } from 'react';
import { Check } from 'lucide-react';

import { ClearableInput } from './ClearableInput';
import type { IEmployeeSearchCandidate } from './EmployeeSearchField';
import baseStyles from './EmployeeSearchField.module.css';
import styles from './EmployeeMultiSearchField.module.css';
import { useEmployeeSearch } from './useEmployeeSearch';

interface IEmployeeMultiSearchFieldProps<T extends IEmployeeSearchCandidate> {
  /** Выбранные: у них в подсказке ✓, повторный клик снимает. */
  selectedIds: ReadonlySet<number>;
  /** Клик по кандидату: выбрать или снять — решает форма. */
  onToggle: (employee: T) => void;
  /** Поиск на сервере (охват фильтрует сервер); term — от 2 символов. */
  search: (term: string, signal: AbortSignal) => Promise<T[]>;
  /** Кандидата нельзя выбрать: строка неактивна (выбранного снять можно всегда). */
  isDisabled?: (employee: T) => boolean;
  /** Пометка под ФИО («Уволен 15.11.2026»); null — без неё. */
  note?: (employee: T) => string | null;
  /** false — новых не добавить (предел выбора), снять выбранных можно. */
  canAdd?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
}

/**
 * Поиск нескольких сотрудников по ФИО (окно «Разовая доплата»): подсказки — переключатели, клик выбирает или снимает,
 * запрос остаётся — из одного поиска можно взять нескольких. Выбранные показывает форма своим списком.
 */
export const EmployeeMultiSearchField = <T extends IEmployeeSearchCandidate>({
  selectedIds,
  onToggle,
  search,
  isDisabled,
  note,
  canAdd = true,
  disabled = false,
  invalid = false,
  describedBy,
}: IEmployeeMultiSearchFieldProps<T>): ReactElement => {
  const [query, setQuery] = useState('');
  const { active, loading, results } = useEmployeeSearch(query, search);

  return (
    <div className={baseStyles.search}>
      <ClearableInput
        value={query}
        onValueChange={setQuery}
        placeholder="Поиск по ФИО"
        disabled={disabled}
        aria-label="Поиск сотрудников по ФИО"
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        autoFocus
        clearLabel="Очистить поиск"
      />
      {active && (
        <ul className={baseStyles.results} aria-label="Сотрудники" aria-busy={loading}>
          {loading && results.length === 0 && <li className={baseStyles.hint}>Поиск…</li>}
          {!loading && results.length === 0 && <li className={baseStyles.hint}>Не найдено</li>}
          {results.map(employee => {
            const selected = selectedIds.has(employee.id);
            const blocked = !selected && (!canAdd || (isDisabled?.(employee) ?? false));
            const employeeNote = note?.(employee) ?? null;
            return (
              <li key={employee.id}>
                <button
                  type="button"
                  className={`${baseStyles.resultButton} ${styles.toggle}`}
                  onClick={() => onToggle(employee)}
                  disabled={disabled || blocked}
                  aria-pressed={selected}
                >
                  <span className={styles.text}>
                    <span>{employee.full_name}</span>
                    {(employee.department || employee.position) && (
                      <span className={baseStyles.muted}>
                        {[employee.department, employee.position].filter(Boolean).join(' · ')}
                      </span>
                    )}
                    {employeeNote && <span className={styles.note}>{employeeNote}</span>}
                  </span>
                  <span className={styles.check} aria-hidden="true">
                    {selected && <Check size={18} />}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
