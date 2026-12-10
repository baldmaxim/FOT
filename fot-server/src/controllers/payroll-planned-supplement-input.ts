/**
 * Ввод, ответы и аудит плановой доплаты «Справочника» (миграции 315, 322, 364) — общие у одиночного добавления и правки
 * (payroll-supplements.controller.ts) и окна на нескольких сотрудников (payroll-planned-supplement-batch.controller.ts,
 * миграция 405).
 */
import type { IPlannedSupplementValue } from '../services/payroll/payroll-terms.service.js';

export const PLANNED_ORDER = { message: 'Дата окончания раньше даты начала', path: ['date_to'] };

export const plannedOrder = (value: { date_from: string; date_to?: string | null }): boolean => (
  !value.date_to || value.date_to >= value.date_from
);

/** 409: у сотрудника уже есть такая же действующая доплата. */
export const PLANNED_SUPPLEMENT_EXISTS = {
  success: false,
  error: 'У сотрудника уже есть такая плановая доплата: та же сумма, даты и комментарий',
  code: 'SUPPLEMENT_EXISTS',
};

/** Аудит: comment undefined (прежний клиент — комментарий не трогали) в JSON не попадает. */
export const plannedAudit = (value: IPlannedSupplementValue | null) => (value && {
  amount: value.amount,
  date_from: value.dateFrom,
  date_to: value.dateTo,
  comment: value.comment,
});
