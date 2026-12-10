import { useCallback, useMemo } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  DISTRIBUTION_KEY,
  type IDeductionDistributionApi,
  type IDistributionPreview,
  type IDistributionRow,
  type IDistributionSplit,
} from '../../../services/deductionDistributionService';
import { rowsWithShares } from '../../../utils/deductionDistribution';

/** Что выбрано в окне. amount — уже проверенная сумма после паузы ввода; нет — null. */
export interface IDistributionDraft {
  distributionId: number | null;
  month: string;
  supervisorId: number | null;
  /** Отсортированы. */
  brigadeIds: readonly string[];
  /** Отсортированы. */
  excludedIds: readonly number[];
  amount: number | null;
}

export interface IDistributionPreviewState {
  /** Превью табеля (дни, отказы, «было», предупреждения); для прежних параметров — не показывается. */
  base: IDistributionPreview | null;
  rows: IDistributionRow[];
  split: IDistributionSplit | null;
  /** Идёт расчёт или показан ответ на прежние параметры — сохранить нельзя. */
  pending: boolean;
  error: unknown;
  /** 409 DISTRIBUTION_PREVIEW_STALE: подставить новое превью сервера (доли пересчитаются по нему). */
  replaceBase: (preview: IDistributionPreview) => void;
}

/**
 * Превью окна «Питание на участок» в два шага, оба — на сервере: табель (дни, отказы, «было») — при смене месяца,
 * начальника или бригад; доли и хеш (/split) — при смене суммы или ✕, по дням того же превью. Ключи запросов несут
 * все параметры: ответ на прежние не попадёт в окно, а показанный «по старым» (keepPreviousData) блокирует
 * сохранение. Рабочих с 0 дней сервер не присылает.
 */
export const useDistributionPreview = (
  api: Pick<IDeductionDistributionApi, 'preview' | 'split'>,
  draft: IDistributionDraft,
  amountSettled: boolean,
): IDistributionPreviewState => {
  const queryClient = useQueryClient();
  const { distributionId, month, supervisorId, brigadeIds, excludedIds, amount } = draft;
  const ready = supervisorId !== null && brigadeIds.length > 0;
  const baseKey = useMemo(
    () => [...DISTRIBUTION_KEY, 'preview', distributionId, month, supervisorId, brigadeIds.join(',')] as const,
    [distributionId, month, supervisorId, brigadeIds],
  );

  const base = useQuery({
    queryKey: baseKey,
    queryFn: ({ signal }) => api.preview({
      month,
      supervisor_employee_id: supervisorId!,
      brigade_ids: [...brigadeIds],
      excluded_employee_ids: [],
      total_amount: null,
      distribution_id: distributionId,
    }, signal),
    enabled: ready,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const baseData = ready && !base.isPlaceholderData ? base.data ?? null : null;

  const split = useQuery({
    queryKey: [...baseKey, baseData?.calculated_at ?? null, excludedIds.join(','), amount],
    queryFn: ({ signal }) => api.split({
      month,
      supervisor_employee_id: supervisorId!,
      brigade_ids: [...brigadeIds],
      excluded_employee_ids: [...excludedIds],
      total_amount: amount!,
      rows: baseData!.rows.map(row => ({ employee_id: row.employee_id, days: row.days, brigade_days: row.brigade_days })),
    }, signal),
    enabled: baseData !== null && amount !== null,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const splitData = baseData !== null && amount !== null && !split.isPlaceholderData ? split.data ?? null : null;

  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds]);
  const rows = useMemo(
    () => (baseData ? rowsWithShares(baseData.rows, excludedSet, splitData) : []),
    [baseData, excludedSet, splitData],
  );

  const replaceBase = useCallback((preview: IDistributionPreview) => {
    queryClient.setQueryData(baseKey, preview);
  }, [queryClient, baseKey]);

  return {
    base: baseData,
    rows,
    split: splitData,
    pending: !amountSettled || (ready && (base.isFetching || base.isPlaceholderData))
      || (amount !== null && baseData !== null && (split.isFetching || split.isPlaceholderData)),
    error: base.error ?? split.error ?? null,
    replaceBase,
  };
};
