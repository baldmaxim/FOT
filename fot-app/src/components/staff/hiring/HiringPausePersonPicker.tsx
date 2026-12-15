import { useState, type FC } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { ClearableInput } from '../../ui/ClearableInput';
import { useDebouncedValue } from '../../../hooks/useDebouncedValue';
import { hiringRequestService, type IHiringPausePerson } from '../../../services/hiringRequestService';
import { PAUSE_PERSON_REASON_LABELS } from './hiringPause';
import ui from '../onboarding/onboarding.module.css';

interface IHiringPausePersonPickerProps {
  requestId: number;
  selected: IHiringPausePerson | null;
  onSelect: (person: IHiringPausePerson) => void;
  disabled?: boolean;
}

/** «Кто приостановил»: подсказки по заявке (заказчик, начальник отдела, вы) и поиск по ФИО среди работающих. */
export const HiringPausePersonPicker: FC<IHiringPausePersonPickerProps> = ({ requestId, selected, onSelect, disabled = false }) => {
  const [search, setSearch] = useState('');
  const term = useDebouncedValue(search.trim(), 300);
  const searching = term.length >= 2;

  const peopleQuery = useQuery({
    queryKey: ['hiring-request', requestId, 'pause-people', searching ? term : ''],
    queryFn: () => hiringRequestService.pausePeople(requestId, searching ? term : ''),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const people = peopleQuery.data ?? [];
  const selectedHidden = selected != null && !people.some(p => p.id === selected.id);
  const shortTerm = search.trim().length === 1;

  return (
    <div className={ui.field}>
      <span className={ui.label}>Кто приостановил <span className={ui.req}>*</span></span>
      <ClearableInput
        value={search}
        onValueChange={setSearch}
        clearLabel="Очистить поиск сотрудника"
        placeholder="Поиск по ФИО"
        autoComplete="off"
        enterKeyHint="search"
        disabled={disabled}
      />
      <span className={ui.hint}>
        {shortTerm ? 'Введите ещё хотя бы одну букву' : searching ? 'Результаты поиска' : 'Подсказки — или найдите по ФИО'}
      </span>
      {selectedHidden && selected && (
        <div className={ui.selectedChip}>
          <Check size={14} aria-hidden="true" /> Выбран: <b>{selected.full_name ?? '—'}</b>
        </div>
      )}
      <div className={ui.optionList} role="radiogroup" aria-label="Кто приостановил">
        {peopleQuery.isLoading && <div className={ui.empty}>Загрузка…</div>}
        {peopleQuery.isError && <div className={ui.empty}>Не удалось загрузить список</div>}
        {!peopleQuery.isLoading && !peopleQuery.isError && people.length === 0 && (
          <div className={ui.empty}>{searching ? 'Никого не нашли' : 'Подсказок нет — найдите сотрудника по ФИО'}</div>
        )}
        {people.map(person => {
          const isSelected = selected?.id === person.id;
          const reason = PAUSE_PERSON_REASON_LABELS[person.reason];
          const meta = [person.position, person.department].filter(Boolean).join(' · ');
          return (
            <button
              key={person.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`${ui.option} ${isSelected ? ui.optionActive : ''}`}
              onClick={() => onSelect(person)}
              disabled={disabled}
            >
              <span className={ui.optionMain}>
                <span className={ui.optionName}>{person.full_name ?? '—'}</span>
                {meta && <span className={ui.optionMeta}>{meta}</span>}
              </span>
              {reason && <span className={ui.tag}>{reason}</span>}
              {isSelected && <Check size={16} className={ui.optionCheck} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
};
