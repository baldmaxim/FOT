import { useState, type FC } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { ClearableInput } from '../../ui/ClearableInput';
import { useDebouncedValue } from '../../../hooks/useDebouncedValue';
import {
  hiringOnboardingService,
  MANAGER_REASON_LABELS,
  type IOnboardingManagerOption,
} from '../../../services/hiringOnboardingService';
import ui from './onboarding.module.css';

interface IOnboardingManagerPickerProps {
  /** Кандидат («Принял оффер») или бланк («Сменить руководителя»). */
  source: { candidateId: number } | { formId: number };
  selected: IOnboardingManagerOption | null;
  onSelect: (option: IOnboardingManagerOption) => void;
  /** Текущий руководитель бланка: помечен, выбрать его повторно нельзя. */
  currentUserId?: string | null;
}

/** Руководитель для бланка: подсказки сервера (утвердил кандидата, руководитель отдела, автор заявки) и поиск по ФИО. */
export const OnboardingManagerPicker: FC<IOnboardingManagerPickerProps> = ({ source, selected, onSelect, currentUserId = null }) => {
  const [search, setSearch] = useState('');
  const term = useDebouncedValue(search.trim(), 300);
  const searching = term.length >= 2;
  const sourceKey = 'candidateId' in source ? `candidate:${source.candidateId}` : `form:${source.formId}`;

  const optionsQuery = useQuery({
    queryKey: ['hiring-onboarding', 'manager-options', sourceKey, searching ? term : ''],
    queryFn: () => hiringOnboardingService.managerOptions(source, searching ? term : ''),
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const options = optionsQuery.data?.options ?? [];
  const selectedHidden = selected != null && !options.some(option => option.user_id === selected.user_id);
  const shortTerm = search.trim().length === 1;

  return (
    <div className={ui.field}>
      <span className={ui.label}>Руководитель <span className={ui.req}>*</span></span>
      <ClearableInput
        value={search}
        onValueChange={setSearch}
        clearLabel="Очистить поиск руководителя"
        placeholder="Поиск по ФИО"
        autoComplete="off"
        enterKeyHint="search"
      />
      <span className={ui.hint}>
        {shortTerm ? 'Введите ещё хотя бы одну букву' : searching ? 'Результаты поиска' : 'Подсказки — или найдите по ФИО'}
      </span>
      {selectedHidden && selected && (
        <div className={ui.selectedChip}>
          <Check size={14} aria-hidden="true" /> Выбран: <b>{selected.full_name ?? '—'}</b>
        </div>
      )}
      <div className={ui.optionList} role="radiogroup" aria-label="Руководитель">
        {optionsQuery.isLoading && <div className={ui.empty}>Загрузка…</div>}
        {optionsQuery.isError && <div className={ui.empty}>Не удалось загрузить список</div>}
        {!optionsQuery.isLoading && !optionsQuery.isError && options.length === 0 && (
          <div className={ui.empty}>{searching ? 'Никого не нашли' : 'Подсказок нет — найдите руководителя по ФИО'}</div>
        )}
        {options.map(option => {
          const isSelected = selected?.user_id === option.user_id;
          const isCurrent = currentUserId != null && option.user_id === currentUserId;
          const reason = MANAGER_REASON_LABELS[option.reason];
          return (
            <button
              key={option.user_id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`${ui.option} ${isSelected ? ui.optionActive : ''}`}
              onClick={() => onSelect(option)}
              disabled={isCurrent}
            >
              <span className={ui.optionMain}>
                <span className={ui.optionName}>{option.full_name ?? '—'}</span>
                {option.position && <span className={ui.optionMeta}>{option.position}</span>}
              </span>
              {isCurrent ? <span className={ui.tag}>сейчас</span> : reason && <span className={ui.tag}>{reason}</span>}
              {isSelected && <Check size={16} className={ui.optionCheck} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
};
