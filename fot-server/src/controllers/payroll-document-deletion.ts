/**
 * Удалённые доплаты и удержания (миграция 402): удаление — пометка, строка остаётся в реестре для истории, расчёты её
 * не видят. Общее для обработчиков разовых и плановых удержаний и разовых доплат: кто удаляет, ответ на правку
 * удалённого и флаг реестра «показать удалённые».
 */
import type { Request } from 'express';

import { loadUserFullName } from '../services/audit-context.helpers.js';
import type { IDocumentDeleter } from '../services/staff-deductions.service.js';
import type { AuthenticatedRequest } from '../types/index.js';

/** Код ответа 409 на правку уже удалённого документа: таблица на экране устарела. */
export const DOCUMENT_DELETED_CODE = 'DOCUMENT_DELETED';

/** 409 на правку удалённого документа. */
export const documentDeletedBody = (error: string) => ({ success: false as const, error, code: DOCUMENT_DELETED_CODE });

/**
 * Реестр просит и удалённые строки: ?include_deleted=1. Только реестры — денежные расчёты флага не знают; прежний
 * клиент его не шлёт и удалённых не видит (не сложит их в итог).
 */
export const includeDeletedQuery = (req: Request): boolean => req.query.include_deleted === '1';

/** Кто удаляет: имя-снимок из профиля; профиля без имени — «Пользователь» (CHECK требует имя). */
export const resolveDeleter = async (req: AuthenticatedRequest): Promise<IDocumentDeleter> => ({
  userId: req.user.id,
  name: (await loadUserFullName(req.user.id))?.trim() || 'Пользователь',
});
