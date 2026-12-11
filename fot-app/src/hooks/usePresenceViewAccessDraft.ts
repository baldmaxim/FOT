import { useCallback, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { adminService } from '../services/adminService';
import { presenceViewAccessService, type IPresenceViewAccess } from '../services/presenceViewAccessService';

interface IUsePresenceViewAccessDraftArgs {
  employeeId: number | null;
  /** Панель открыта и вкладка доступна: иначе запросы не шлём (другим сервер ответит 403). */
  enabled: boolean;
}

/** Строка списка объектов вкладки: активные объекты СКУД и назначенные архивные. */
export interface IPresenceViewObjectOption {
  id: string;
  name: string;
  archived: boolean;
}

export interface IPresenceViewAccessDraft {
  /** Галочка (у уволенного — «вернётся при восстановлении»). */
  granted: boolean;
  restorePending: boolean;
  selectedIds: string[];
  options: IPresenceViewObjectOption[];
  toggleGranted: () => void;
  toggleObject: (objectId: string) => void;
  /** Черновик отличается от сохранённого. Пока состояние или список объектов не загружены — всегда false. */
  hasChanges: boolean;
  isLoading: boolean;
  isError: boolean;
  reset: () => void;
  /** Один PUT: галочка и список вместе. */
  save: () => Promise<void>;
}

const queryKeyFor = (employeeId: number | null) => ['admin-presence-view-access', employeeId ?? 0] as const;

const sameIds = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every(id => set.has(id));
};

/**
 * Черновик вкладки «Сотрудники на объектах» (миграция 409) — как у «Проживания»: выбор хранится вместе с сотрудником,
 * для которого сделан, а пока данные не загрузились (или загрузка упала), изменений нет — общий «Сохранить» панели не
 * перезапишет доступ вслепую.
 */
export const usePresenceViewAccessDraft = ({
  employeeId,
  enabled,
}: IUsePresenceViewAccessDraftArgs): IPresenceViewAccessDraft => {
  const queryClient = useQueryClient();
  const queryKey = queryKeyFor(employeeId);
  const stateQuery = useQuery<IPresenceViewAccess>({
    queryKey,
    queryFn: () => presenceViewAccessService.get(employeeId as number),
    enabled: enabled && employeeId != null,
    staleTime: 30_000,
  });
  // Тот же ключ и запрос, что у вкладки «Объекты»: только активные объекты.
  const objectsQuery = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['admin-skud-objects-list'],
    queryFn: () => adminService.listSkudObjectsForAssignment(),
    enabled,
    staleTime: 5 * 60_000,
  });

  const savedGranted = stateQuery.data ? stateQuery.data.granted || stateQuery.data.restore_pending : false;
  const savedIds = useMemo(() => (stateQuery.data?.objects ?? []).map(object => object.id), [stateQuery.data]);

  const [edit, setEdit] = useState<{ employeeId: number | null; granted: boolean; objectIds: string[] } | null>(null);
  const own = edit && edit.employeeId === employeeId ? edit : null;
  const granted = own ? own.granted : savedGranted;
  const selectedIds = own ? own.objectIds : savedIds;
  const loaded = stateQuery.isSuccess && objectsQuery.isSuccess;
  const hasChanges = loaded && (granted !== savedGranted || !sameIds(selectedIds, savedIds));

  const options = useMemo<IPresenceViewObjectOption[]>(() => {
    const active = (objectsQuery.data ?? []).map(object => ({ id: object.id, name: object.name, archived: false }));
    const activeIds = new Set(active.map(object => object.id));
    const archived = (stateQuery.data?.objects ?? [])
      .filter(object => !activeIds.has(object.id))
      .map(object => ({ id: object.id, name: object.name, archived: true }));
    return [...active, ...archived];
  }, [objectsQuery.data, stateQuery.data]);

  const toggleGranted = useCallback(() => {
    setEdit(prev => {
      const base = prev && prev.employeeId === employeeId ? prev : { employeeId, granted: savedGranted, objectIds: savedIds };
      return { ...base, granted: !base.granted };
    });
  }, [employeeId, savedGranted, savedIds]);

  const toggleObject = useCallback((objectId: string) => {
    setEdit(prev => {
      const base = prev && prev.employeeId === employeeId ? prev : { employeeId, granted: savedGranted, objectIds: savedIds };
      const objectIds = base.objectIds.includes(objectId)
        ? base.objectIds.filter(id => id !== objectId)
        : [...base.objectIds, objectId];
      return { ...base, objectIds };
    });
  }, [employeeId, savedGranted, savedIds]);

  const reset = useCallback(() => setEdit(null), []);

  const save = useCallback(async () => {
    if (!hasChanges || employeeId == null) return;
    const next = await presenceViewAccessService.set(employeeId, granted, selectedIds);
    queryClient.setQueryData(queryKeyFor(employeeId), next);
    setEdit(null);
  }, [hasChanges, employeeId, granted, selectedIds, queryClient]);

  return {
    granted,
    restorePending: stateQuery.data?.restore_pending === true,
    selectedIds,
    options,
    toggleGranted,
    toggleObject,
    hasChanges,
    isLoading: stateQuery.isLoading || objectsQuery.isLoading,
    isError: stateQuery.isError || objectsQuery.isError,
    reset,
    save,
  };
};
