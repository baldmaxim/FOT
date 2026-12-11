import type { FC } from 'react';

import type { IPresenceViewObjectOption } from '../../hooks/usePresenceViewAccessDraft';
import styles from '../../pages/admin/Admin.module.css';

interface IPresenceViewAccessTabProps {
  granted: boolean;
  restorePending: boolean;
  onToggleGranted: () => void;
  options: IPresenceViewObjectOption[];
  selectedIds: string[];
  onToggleObject: (objectId: string) => void;
  search: string;
  loading: boolean;
  error: boolean;
}

const normalize = (value: string): string => value.replace(/ё/giu, 'е').replace(/\s+/g, ' ').trim().toLowerCase();

const objectLabel = (option: IPresenceViewObjectOption): string => (option.archived ? `${option.name} (в архиве)` : option.name);

/**
 * Вкладка «Сотрудники на объектах» в панели назначений (миграция 409): галочка и свой список объектов — экран и его
 * выгрузки только по ним и только на просмотр. Место работы (вкладка «Объекты») не меняется.
 */
export const PresenceViewAccessTab: FC<IPresenceViewAccessTabProps> = ({
  granted, restorePending, onToggleGranted, options, selectedIds, onToggleObject, search, loading, error,
}) => {
  if (loading) return <div className={styles.departmentAccessEmpty}>Загрузка...</div>;
  if (error) return <div className={styles.departmentAccessEmpty}>Не удалось загрузить доступ</div>;

  const selectedSet = new Set(selectedIds);
  const query = normalize(search);
  const filtered = query ? options.filter(option => normalize(option.name).includes(query)) : options;
  const selected = filtered.filter(option => selectedSet.has(option.id));
  const rest = filtered.filter(option => !selectedSet.has(option.id) && !option.archived);
  const activeSelected = options.filter(option => selectedSet.has(option.id) && !option.archived).length;

  const note = restorePending && granted
    ? 'Уволен: доступ вернётся при восстановлении. Снимите галочку, чтобы не возвращать.'
    : !granted
      ? 'Без галочки выбранные объекты доступа не дают.'
      : activeSelected === 0
        ? 'Объекты не выбраны — экран будет пустым.'
        : 'Только просмотр выбранных объектов; место работы не меняется.';

  const renderItem = (option: IPresenceViewObjectOption, keyPrefix: string) => {
    const checked = selectedSet.has(option.id);
    return (
      <label
        key={`${keyPrefix}-${option.id}`}
        className={`${styles.departmentAccessItem} ${checked ? styles.departmentAccessItemChecked : ''}`}
      >
        <input type="checkbox" checked={checked} onChange={() => onToggleObject(option.id)} />
        <span className={styles.departmentAccessItemLabel}>{objectLabel(option)}</span>
      </label>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      <label className={`${styles.departmentAccessItem} ${granted ? styles.departmentAccessItemChecked : ''}`}>
        <input type="checkbox" checked={granted} onChange={onToggleGranted} />
        <span className={styles.departmentAccessItemLabel}>
          Видеть «Сотрудники на объектах» по выбранным объектам
          <span className={styles.departmentAccessItemNote}>{note}</span>
        </span>
      </label>
      {selected.length > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>Выбранные ({selected.length})</div>
          {selected.map(option => renderItem(option, 'selected'))}
        </>
      )}
      {rest.length > 0 && <div className={styles.departmentAccessGroupHeader}>Объекты</div>}
      {rest.map(option => renderItem(option, 'rest'))}
      {filtered.length === 0 && (
        <div className={styles.departmentAccessEmpty}>
          {query ? 'По запросу ничего не найдено' : 'Нет доступных объектов'}
        </div>
      )}
    </div>
  );
};
