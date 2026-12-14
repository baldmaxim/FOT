import type { SetStateAction } from 'react';

import { useSessionState } from './useSessionState';
import { parseString, SHARED_FIO_SEARCH_KEY } from '../utils/sessionState';

/**
 * Общий «Поиск по ФИО» Кадров, Зарплаты и Согласований (utils/sessionState → SHARED_FIO_SEARCH_KEY): у каждой учётки свой,
 * переживает переходы между разделами и F5, при выходе стирается. Экраны с ним одновременно не смонтированы
 * (вкладка хаба одна, разделы — разные роуты), значение переходит через хранилище при монтировании.
 */
export const useSharedFioSearch = (): [string, (next: SetStateAction<string>) => void] => (
  useSessionState(SHARED_FIO_SEARCH_KEY, '', { parse: parseString })
);
