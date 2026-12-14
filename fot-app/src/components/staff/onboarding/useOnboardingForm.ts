import { useCallback, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import {
  hiringOnboardingService,
  type IOnboardingActionResult,
  type IOnboardingFormDetail,
  type OnboardingDraftPatch,
} from '../../../services/hiringOnboardingService';
import {
  buildOnboardingPatch,
  errorMessage,
  isStaleError,
  missingFieldsOf,
  ONBOARDING_LIST_QK,
  onboardingFormQk,
  validateStartDate,
} from './onboardingFormat';

/**
 * Карточка бланка и её черновик: правки руководителя копятся локально, «Сохранить» шлёт только изменённые поля с
 * версией бланка; «Отправить» сначала сохраняет и берёт версию из ответа. Каждое действие возвращает свежую карточку —
 * она кладётся в кэш, список перечитывается.
 */
export const useOnboardingForm = (formId: number, onLostAccess: () => void) => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery<IOnboardingFormDetail>({
    queryKey: onboardingFormQk(formId),
    queryFn: () => hiringOnboardingService.getById(formId),
    staleTime: 0,
    refetchOnMount: true,
    retry: false,
  });
  const [draft, setDraft] = useState<OnboardingDraftPatch>({});
  const [missing, setMissing] = useState<string[] | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);

  const form = query.data ?? null;
  const patch = useMemo(() => (form ? buildOnboardingPatch(form, draft) : {}), [form, draft]);
  const dirty = Object.keys(patch).length > 0;

  const updateDraft = useCallback((next: OnboardingDraftPatch) => setDraft(prev => ({ ...prev, ...next })), []);

  const applyResult = (result: IOnboardingActionResult): IOnboardingFormDetail | null => {
    void queryClient.invalidateQueries({ queryKey: ONBOARDING_LIST_QK });
    // Бейдж «Бланк: …» у кандидата в окне заявки на поиск.
    void queryClient.invalidateQueries({ queryKey: ['hiring-request'] });
    setDraft({});
    setMissing(null);
    setStale(false);
    if (!result.form) {
      toast.info('Бланк больше вам не доступен');
      onLostAccess();
      return null;
    }
    queryClient.setQueryData(onboardingFormQk(formId), result.form);
    return result.form;
  };

  const handleError = (error: unknown): void => {
    if (isStaleError(error)) {
      setStale(true);
      toast.error(errorMessage(error));
      return;
    }
    const missingList = missingFieldsOf(error);
    if (missingList && missingList.length > 0) {
      setMissing(missingList);
      toast.error('Заполните пункты бланка');
      return;
    }
    toast.error(errorMessage(error));
    // Статус уже другой (решили в другом окне) — показываем актуальный бланк.
    if (error instanceof ApiError && error.status === 409) void query.refetch();
  };

  const validationError = (): string | null => {
    if (patch.start_date !== undefined) {
      const dateError = validateStartDate(patch.start_date);
      if (dateError) return dateError;
    }
    if (patch.employee_full_name !== undefined && patch.employee_full_name === '') return 'Укажите ФИО работника';
    return null;
  };

  /** PATCH изменённых полей; без правок — текущая карточка. Ошибка пробрасывается. */
  const saveDraft = async (): Promise<IOnboardingFormDetail | null> => {
    if (!form) return null;
    if (!dirty) return form;
    const invalid = validationError();
    if (invalid) {
      toast.error(invalid);
      return null;
    }
    return applyResult(await hiringOnboardingService.saveDraft(form.id, form.version, patch));
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      if (await saveDraft()) toast.success('Бланк сохранён');
    } catch (error) {
      handleError(error);
    } finally {
      setBusy(false);
    }
  };

  const submit = async (): Promise<void> => {
    setBusy(true);
    try {
      const current = await saveDraft();
      if (!current) return;
      if (applyResult(await hiringOnboardingService.submit(current.id, current.version))) {
        toast.success('Бланк отправлен на проверку кадрам');
      }
    } catch (error) {
      handleError(error);
    } finally {
      setBusy(false);
    }
  };

  /** Действие без черновика (вернуть, согласовать, оформить…); true — успех (окно действия закрывается). */
  const run = async (action: () => Promise<IOnboardingActionResult>, success: string): Promise<boolean> => {
    setBusy(true);
    try {
      applyResult(await action());
      toast.success(success);
      return true;
    } catch (error) {
      handleError(error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** «Обновить» после 409 stale: несохранённые правки сбрасываются, бланк перечитывается. */
  const reload = async (): Promise<void> => {
    setDraft({});
    setStale(false);
    setMissing(null);
    await query.refetch();
  };

  return { query, form, draft, updateDraft, dirty, missing, stale, busy, save, submit, run, reload };
};
