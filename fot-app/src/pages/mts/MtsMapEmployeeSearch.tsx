import { type FC, type KeyboardEvent, useId, useMemo, useState } from 'react';
import { SearchInput } from '../../components/ui/SearchInput';
import { filterByFio } from '../../utils/fioSearch';
import styles from './LocationsMap.module.css';

export interface IMapSearchOption {
  subscriberId: number;
  label: string;
  /** Телефон — различить две SIM одного сотрудника. */
  phone: string | null;
}

interface IMtsMapEmployeeSearchProps {
  options: IMapSearchOption[];
  onSelect: (subscriberId: number) => void;
}

const MAX_MATCHES = 10;

/** «Найти сотрудника» над картой: ФИО (ё/е, раскладка, одна опечатка) → карта переходит к его точке. */
export const MtsMapEmployeeSearch: FC<IMtsMapEmployeeSearchProps> = ({ options, onSelect }) => {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const listId = useId();

  const matches = useMemo(
    () => (query.trim() ? filterByFio(options, option => option.label, query).slice(0, MAX_MATCHES) : []),
    [options, query],
  );

  const choose = (option: IMapSearchOption) => {
    setQuery(option.label);
    setOpen(false);
    onSelect(option.subscriberId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && matches.length > 0) {
      event.preventDefault();
      choose(matches[0]);
    } else if (event.key === 'Escape') {
      setOpen(false);
    }
  };

  const showList = open && query.trim() !== '';

  return (
    <div className={styles.searchBox}>
      <SearchInput
        value={query}
        onValueChange={(value) => { setQuery(value); setOpen(true); }}
        clearable
        placeholder="Найти сотрудника"
        aria-label="Найти сотрудника на карте"
        aria-expanded={showList}
        aria-controls={listId}
        role="combobox"
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={handleKeyDown}
      />
      {showList && (
        <ul id={listId} className={styles.searchList} role="listbox">
          {matches.length === 0 && <li className={styles.searchEmpty}>Нет на карте</li>}
          {matches.map(option => (
            <li key={option.subscriberId} role="option" aria-selected="false">
              <button
                type="button"
                className={styles.searchOption}
                // Клик не уводит фокус из поля — иначе список закрылся бы до выбора.
                onMouseDown={event => event.preventDefault()}
                onClick={() => choose(option)}
              >
                <span>{option.label}</span>
                {option.phone && <span className={styles.searchOptionPhone}>{option.phone}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
