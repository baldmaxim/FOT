// Подписи статусов дня в режиме «Уволенные» (сетка и окно истории отправок в 1С) — те же, что в табеле ФОТ.
import type { TimesheetStatus } from '../types';
import { getStatusLabel } from './correctionStatus';

export const dismissalDayStatusLabel = (status: string): string =>
  status === 'work' ? 'Работа' : getStatusLabel(status as TimesheetStatus);
