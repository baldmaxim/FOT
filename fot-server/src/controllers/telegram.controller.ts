/**
 * «Подключить Telegram» (миграция 399): статус своей привязки, новая ссылка, отвязка. Только для себя.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import {
  createTelegramLink,
  getTelegramStatus,
  isTelegramEligible,
  unlinkTelegram,
} from '../services/telegram/telegram-link.service.js';
import { isTelegramConfigured } from '../services/telegram/telegram-config.js';

const me = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await getTelegramStatus(req) });
  } catch (err) {
    console.error('telegram.me error:', err instanceof Error ? err.message : err);
    res.status(500).json({ success: false, error: 'Не удалось получить статус Telegram' });
  }
};

const link = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!isTelegramConfigured()) {
      res.status(409).json({ success: false, error: 'Telegram-бот не настроен' });
      return;
    }
    if (!(await isTelegramEligible(req))) {
      res.status(403).json({ success: false, error: 'Уведомления в Telegram вам не предназначены' });
      return;
    }
    res.json({ success: true, data: await createTelegramLink(req.user.id) });
  } catch (err) {
    console.error('telegram.link error:', err instanceof Error ? err.message : err);
    res.status(500).json({ success: false, error: 'Не удалось создать ссылку' });
  }
};

const unlink = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await unlinkTelegram(req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error('telegram.unlink error:', err instanceof Error ? err.message : err);
    res.status(500).json({ success: false, error: 'Не удалось отключить Telegram' });
  }
};

export const telegramController = { me, link, unlink };
