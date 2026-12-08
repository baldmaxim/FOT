import { apiClient } from '../api/client';

/** «Подключить Telegram» (миграция 399): своя привязка к боту уведомлений. */
export interface ITelegramStatus {
  /** Бот настроен на сервере. */
  configured: boolean;
  /** Уведомления в Telegram положены этой учётке (руководители). */
  eligible: boolean;
  linked: boolean;
  username: string | null;
  linked_at: string | null;
}

export interface ITelegramLink {
  url: string;
  expires_at: string;
}

interface IApiResponse<T> {
  success?: boolean;
  data: T;
}

export const TELEGRAM_STATUS_QK = ['telegram-status'];

export const telegramService = {
  async getStatus(): Promise<ITelegramStatus> {
    const res = await apiClient.get<IApiResponse<ITelegramStatus>>('/telegram/me');
    return res.data;
  },

  /** 409 — бот не настроен, 403 — учётке не положено. */
  async createLink(): Promise<ITelegramLink> {
    const res = await apiClient.post<IApiResponse<ITelegramLink>>('/telegram/link', {});
    return res.data;
  },

  async unlink(): Promise<void> {
    await apiClient.delete('/telegram/link');
  },
};
