/**
 * «Организации заказчиков» экрана «Сотрудники на объектах» (миграция 397):
 *  - GET /api/skud/presence-customer-orgs — подрядные организации с отметкой;
 *  - PUT /api/skud/presence-customer-orgs — заменить набор отметок (идемпотентно).
 * Доступ — правка «Настроек СКУД» (requirePageAccess в роутере).
 */
import { Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../types/index.js';
import { listCustomerOrgs, setCustomerOrgs } from '../services/skud-presence-customer-orgs.service.js';

export const MAX_CUSTOMER_ORG_IDS = 1000;

export const customerOrgsSchema = z.object({
  org_ids: z.array(z.string().uuid('Некорректный id организации'))
    .max(MAX_CUSTOMER_ORG_IDS, `Не больше ${MAX_CUSTOMER_ORG_IDS} организаций`),
}).strict();

export const skudPresenceCustomerOrgsController = {
  async list(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      res.json({ success: true, data: await listCustomerOrgs() });
    } catch (error) {
      console.error('List presence customer orgs error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить организации' });
    }
  },

  async save(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Unauthorized' });
        return;
      }
      const input = customerOrgsSchema.parse(req.body);
      const result = await setCustomerOrgs(input.org_ids, { req, userId: req.user.id });
      res.json({ success: true, data: result.orgs, changed: result.changed });
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ success: false, error: error.errors[0].message });
        return;
      }
      console.error('Save presence customer orgs error:', error);
      res.status(500).json({ success: false, error: 'Не удалось сохранить организации заказчиков' });
    }
  },
};
