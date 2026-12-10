import { useMemo, useState } from 'react';

import { ApiError } from '../../../api/client';
import {
  BATCH_MAX_EMPLOYEES,
  batchRefusalErrors,
  type IBatchCandidate,
  type IBatchPick,
} from '../../../utils/employeeBatch';

/** Отказ сохранения пакета: message — ошибка окна; rows — причины легли в строки; reused — окно уже сохранено. */
export interface IBatchSaveFailure {
  message: string;
  rows: boolean;
  reused: boolean;
}

/**
 * Выбранные окна «на нескольких» (доплаты и удержания): клик по подсказке выбирает или снимает, у строки своя сумма и
 * ✕. Ответ сервера по строке (нет доступа, уволен, пересечение) держится до правки этой строки. onEdit — снять
 * ошибку окна при любой правке выбора. initial — выбранные при открытии («Копировать»: сотрудник строки).
 */
export const useEmployeeBatchPicks = <C extends IBatchCandidate>(
  isUnavailable: (candidate: C) => boolean,
  onEdit: () => void,
  initial: readonly IBatchPick<C>[] = [],
) => {
  const [picks, setPicks] = useState<IBatchPick<C>[]>(() => [...initial]);
  const [serverErrors, setServerErrors] = useState<ReadonlyMap<number, string>>(new Map());
  const selectedIds = useMemo(() => new Set(picks.map(pick => pick.candidate.id)), [picks]);

  const forgetServerError = (employeeId: number) => {
    if (!serverErrors.has(employeeId)) return;
    setServerErrors(current => new Map([...current].filter(([id]) => id !== employeeId)));
  };

  const toggle = (candidate: C) => {
    onEdit();
    forgetServerError(candidate.id);
    setPicks(current => {
      if (current.some(pick => pick.candidate.id === candidate.id)) {
        return current.filter(pick => pick.candidate.id !== candidate.id);
      }
      if (current.length >= BATCH_MAX_EMPLOYEES || isUnavailable(candidate)) return current;
      return [...current, { candidate, amount: '' }];
    });
  };

  const changeAmount = (employeeId: number, amount: string) => {
    onEdit();
    forgetServerError(employeeId);
    setPicks(current => current.map(pick => (pick.candidate.id === employeeId ? { ...pick, amount } : pick)));
  };

  const remove = (employeeId: number) => {
    onEdit();
    forgetServerError(employeeId);
    setPicks(current => current.filter(pick => pick.candidate.id !== employeeId));
  };

  /** Ошибка сохранения (миграции 396/405): причины по сотрудникам — в их строки до правки строки. */
  const applySaveError = (err: unknown): IBatchSaveFailure => {
    const apiError = err instanceof ApiError ? err : null;
    const rows = apiError ? batchRefusalErrors(apiError) : new Map<number, string>();
    if (rows.size > 0) setServerErrors(rows);
    return {
      message: apiError?.message || 'Не удалось сохранить',
      rows: rows.size > 0,
      reused: apiError?.code === 'BATCH_OPERATION_REUSED',
    };
  };

  return {
    picks,
    selectedIds,
    canAdd: picks.length < BATCH_MAX_EMPLOYEES,
    toggle,
    changeAmount,
    remove,
    serverErrors,
    setServerErrors,
    /** Сменили общее поле (месяц, период) — прежние ответы сервера по строкам больше не верны. */
    clearServerErrors: () => setServerErrors(new Map()),
    applySaveError,
  };
};

export type EmployeeBatchPicks<C extends IBatchCandidate> = ReturnType<typeof useEmployeeBatchPicks<C>>;
