import { useMemo, useState, type FC } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ModalShell } from '../../../components/ui/ModalShell';
import { ClearableInput } from '../../../components/ui/ClearableInput';
import { useToast } from '../../../contexts/ToastContext';
import { presenceByObjectQueryKey } from '../../../hooks/useEmployeeDirectory';
import { skudService } from '../../../services/skudService';
import type { IPresenceCustomerOrg } from '../../../types';
import { includesText } from '../../../utils/fioSearch';
import styles from './PresenceCustomerOrgsModal.module.css';

const CUSTOMER_ORGS_QUERY_KEY = ['presence-customer-orgs'] as const;

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => (
  a.size === b.size && [...a].every(id => b.has(id))
);

interface IPresenceCustomerOrgsModalProps {
  onClose: () => void;
}

/**
 * «Организации заказчиков»: какие подрядные организации экран «Сотрудники на объектах» показывает отдельной
 * строкой. Только показ — для «Зарплаты», 1С и пропусков они остаются подрядчиками.
 */
export const PresenceCustomerOrgsModal: FC<IPresenceCustomerOrgsModalProps> = ({ onClose }) => {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState('');
  // null — пользователь ещё ничего не менял: галочки берутся из ответа сервера.
  const [draft, setDraft] = useState<Set<string> | null>(null);

  const { data: orgs = [], isLoading, isError, refetch } = useQuery<IPresenceCustomerOrg[]>({
    queryKey: CUSTOMER_ORGS_QUERY_KEY,
    queryFn: ({ signal }) => skudService.getPresenceCustomerOrgs(signal),
    staleTime: 0,
    // Каждое открытие — свежий список: сохранение заменяет набор целиком, и старый список затёр бы
    // отметки, которые другой администратор поставил после прошлого открытия.
    refetchOnMount: 'always',
    retry: false,
  });

  const saved = useMemo(
    () => new Set(orgs.filter(org => org.is_customer).map(org => org.id)),
    [orgs],
  );
  const selected = draft ?? saved;
  const isDirty = !sameSet(selected, saved);

  const visibleOrgs = useMemo(() => {
    const q = search.trim();
    return q === '' ? orgs : orgs.filter(org => includesText(org.name, q));
  }, [orgs, search]);

  const mutation = useMutation({
    mutationFn: (orgIds: string[]) => skudService.savePresenceCustomerOrgs(orgIds),
    onSuccess: (next) => {
      queryClient.setQueryData(CUSTOMER_ORGS_QUERY_KEY, next);
      void queryClient.invalidateQueries({ queryKey: presenceByObjectQueryKey() });
      toast.success('Организации заказчиков сохранены');
      onClose();
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить');
    },
  });

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setDraft(next);
  };

  const handleSave = () => {
    if (!isDirty || mutation.isPending) return;
    mutation.mutate([...selected]);
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <ModalShell
      onClose={onClose}
      overlayClassName={styles.overlay}
      containerClassName={styles.modal}
      aria-labelledby="presence-customer-orgs-title"
    >
      {({ requestClose }) => (
        <>
          <div className={styles.header}>
            <span id="presence-customer-orgs-title" className={styles.title}>Организации заказчиков</span>
            <button type="button" className={styles.close} onClick={requestClose} aria-label="Закрыть">×</button>
          </div>

          <div className={styles.body}>
            <p className={styles.hint}>
              Отмеченные организации на этом экране и в выгрузках Excel показываются строкой «Организации
              заказчиков» вместо «Подрядных организаций». В «Зарплате», 1С и пропусках они остаются подрядчиками.
            </p>

            <ClearableInput
              value={search}
              onValueChange={setSearch}
              clearLabel="Очистить поиск организации"
              placeholder="Поиск организации"
              className={styles.search}
              disabled={isLoading || isError}
            />

            <div className={styles.counter}>
              Отмечено: {selected.size}
              {search.trim() !== '' && ` · найдено ${visibleOrgs.length} из ${orgs.length}`}
            </div>

            <div className={styles.list}>
              {isLoading && <div className={styles.state}>Загрузка…</div>}
              {isError && (
                <div className={styles.state}>
                  Не удалось загрузить организации.{' '}
                  <button type="button" className={styles.retry} onClick={() => void refetch()}>Повторить</button>
                </div>
              )}
              {!isLoading && !isError && visibleOrgs.length === 0 && (
                <div className={styles.state}>Организации не найдены</div>
              )}
              {!isLoading && !isError && visibleOrgs.map(org => (
                <label key={org.id} className={styles.item}>
                  <input
                    type="checkbox"
                    className={styles.checkbox}
                    checked={selected.has(org.id)}
                    onChange={() => toggle(org.id)}
                    disabled={mutation.isPending}
                  />
                  <span className={styles.itemName}>{org.name}</span>
                </label>
              ))}
            </div>
          </div>

          <div className={styles.footer}>
            <button type="button" className={styles.cancel} onClick={requestClose} disabled={mutation.isPending}>
              Отмена
            </button>
            <button
              type="button"
              className={styles.submit}
              onClick={handleSave}
              disabled={!isDirty || mutation.isPending || isLoading || isError}
            >
              {mutation.isPending ? 'Сохранение…' : 'Сохранить'}
            </button>
          </div>
        </>
      )}
    </ModalShell>,
    document.body,
  );
};
