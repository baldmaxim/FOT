/**
 * Счётчик «Зарплаты» на «Условиях оплаты»: начислено − удержано сегодня по СУ-10 и СМ и за месяц. Гард маршрута —
 * просмотр «/salary/terms»; суммы — по охвату пользователя. Дата — сегодня по МСК, в запросе не принимается.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { getLiveCounter } from '../services/payroll/payroll-live-counter.service.js';

/** GET /api/payroll/live-counter — pending, пока суммы считаются в фоне (первый запрос дня). */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await getLiveCounter(req) });
  } catch (err) {
    console.error('payrollLiveCounter.get error:', err);
    res.status(500).json({ success: false, error: 'Ошибка счётчика зарплаты' });
  }
};

export const payrollLiveCounterController = { get };
