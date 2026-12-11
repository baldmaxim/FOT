/**
 * Вкладка «Сотрудники на объектах» в «Система → Назначения сотрудников» (миграция 409): персональный просмотр экрана
 * только по выбранным объектам.
 *
 * Гарды маршрута: /admin/users/access (GET — view, PUT — edit), экран и «Все объекты» ПО РОЛИ (requireRolePageAccess) —
 * получивший галочку раздавать её не может. Здесь — строгий охват «вся организация» у выдающего (isStrictOrgWide):
 * галочку и объекты задаёт только тот, кто сам видит всю организацию; сбой проверки — отказ.
 *
 * Сохранение — одно: галочка и список объектов в одной транзакции с одной записью аудита; без изменений — ни записи,
 * ни аудита, ни оповещения. profile:access_changed — после COMMIT всем учёткам сотрудника.
 */
import type { Response } from 'express';
import { z } from 'zod';

import { withTransaction } from '../config/postgres.js';
import { auditService } from '../services/audit.service.js';
import { hasAllDepartmentsScope } from '../services/data-scope.service.js';
import {
  isStrictOrgWide,
  loadPresenceViewAccessState,
  PresenceViewAccessError,
  savePresenceViewAccess,
} from '../services/presence-view-access.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { emitAccessChangedForEmployee } from './staff-tab-access.controller.js';

/** Сколько объектов можно выбрать одному сотруднику — с запасом к числу объектов СКУД. */
const MAX_OBJECTS = 500;

const bodySchema = z.object({
  granted: z.boolean(),
  object_ids: z.array(z.string().uuid()).max(MAX_OBJECTS),
});

const NOT_ORG_WIDE = { success: false, error: 'Выдавать доступ может только тот, кто видит всю организацию' };

const parseEmployeeId = (raw: unknown): number | null => {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const isRequestOrgWide = async (req: AuthenticatedRequest): Promise<boolean> => isStrictOrgWide({
  userId: req.user.id,
  isAdmin: req.user.is_admin,
  roleCode: req.user.role_code,
  allDepartmentsScope: await hasAllDepartmentsScope(req),
});

export const presenceViewAccessController = {
  /** GET /api/admin/employees/:id/presence-view-access → { granted, restore_pending, objects } */
  async get(req: AuthenticatedRequest, res: Response): Promise<void> {
    const employeeId = parseEmployeeId(req.params.id);
    if (!employeeId) {
      res.status(400).json({ success: false, error: 'Некорректный сотрудник' });
      return;
    }
    try {
      if (!(await isRequestOrgWide(req))) {
        res.status(403).json(NOT_ORG_WIDE);
        return;
      }
      const state = await loadPresenceViewAccessState(employeeId);
      if (!state) {
        res.status(404).json({ success: false, error: 'Сотрудник не найден' });
        return;
      }
      res.json({ success: true, data: state });
    } catch (err) {
      console.error('presenceViewAccess.get error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки доступа «Сотрудники на объектах»' });
    }
  },

  /** PUT /api/admin/employees/:id/presence-view-access { granted, object_ids } → новое состояние */
  async set(req: AuthenticatedRequest, res: Response): Promise<void> {
    const employeeId = parseEmployeeId(req.params.id);
    if (!employeeId) {
      res.status(400).json({ success: false, error: 'Некорректный сотрудник' });
      return;
    }
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректные данные доступа' });
      return;
    }
    try {
      if (!(await isRequestOrgWide(req))) {
        res.status(403).json(NOT_ORG_WIDE);
        return;
      }
      const result = await withTransaction(async (client) => {
        const saved = await savePresenceViewAccess(client, {
          employeeId,
          granted: parsed.data.granted,
          objectIds: parsed.data.object_ids,
          actorUserId: req.user.id,
        });
        if (saved.changed) {
          await auditService.logFromRequestWithClient(client, req, req.user.id, 'EMPLOYEE_PRESENCE_VIEW_ACCESS_CHANGED', {
            entityType: 'employee',
            entityId: String(employeeId),
            details: {
              employee_id: employeeId,
              employee_name: saved.employeeName,
              granted_before: saved.grantedBefore,
              granted_after: saved.grantedAfter,
              restore_revoked: saved.restoreRevoked,
              added: saved.added.map(object => ({ id: object.id, name: object.name })),
              removed: saved.removed.map(object => ({ id: object.id, name: object.name })),
            },
          });
        }
        return saved;
      });
      if (result.changed) {
        // Сохранение уже зафиксировано: сбой оповещения не превращается в ошибку — профиль обновится при следующей загрузке.
        await emitAccessChangedForEmployee(employeeId).catch((err: unknown) => {
          console.warn('[presence-view-access] profile:access_changed emit failed:', err instanceof Error ? err.message : err);
        });
      }
      res.json({ success: true, data: result.state });
    } catch (err) {
      if (err instanceof PresenceViewAccessError) {
        res.status(err.status).json({ success: false, error: err.message });
        return;
      }
      console.error('presenceViewAccess.set error:', err);
      res.status(500).json({ success: false, error: 'Ошибка сохранения доступа «Сотрудники на объектах»' });
    }
  },
};
