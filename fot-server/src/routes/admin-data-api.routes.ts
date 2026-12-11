import { Router, type NextFunction, type Request, type Response } from 'express';
import { adminDataApiController } from '../controllers/admin-data-api.controller.js';
import { authenticate, requirePageAccess } from '../middleware/auth.js';
import { twoFactorLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.use(authenticate);

const view = requirePageAccess('/admin/data-api', 'view');
const edit = requirePageAccess('/admin/data-api', 'edit');

/**
 * Код 2FA в теле (ключ с доступом к учёткам портала, миграция 410) — под лимит попыток 2FA: перебор шестизначного кода
 * упирается в тот же порог, что и вход. Запросы без кода лимит не трогает.
 */
const limitTotpAttempts = (req: Request, res: Response, next: NextFunction): void => {
  const code = (req.body as { totp_code?: unknown } | undefined)?.totp_code;
  if (typeof code === 'string' && code.trim() !== '') {
    void twoFactorLimiter(req, res, next);
    return;
  }
  next();
};

router.get('/keys', view, adminDataApiController.listKeys);
router.post('/keys', edit, limitTotpAttempts, adminDataApiController.createKey);
router.patch('/keys/:id', edit, limitTotpAttempts, adminDataApiController.updateKey);
// Отзыв — любому редактору и без 2FA: он только сужает доступ.
router.delete('/keys/:id', edit, adminDataApiController.revokeKey);
// Безвозвратное удаление (только отозванный/истёкший ключ) — вместе с логами и доступами.
router.delete('/keys/:id/purge', edit, limitTotpAttempts, adminDataApiController.deleteKey);

router.get('/keys/:id/tables', view, adminDataApiController.getKeyTables);
router.put('/keys/:id/tables', edit, limitTotpAttempts, adminDataApiController.updateKeyTables);
router.get('/keys/:id/logs', view, adminDataApiController.getKeyLogs);

router.get('/db-schema', view, adminDataApiController.getDbSchema);

export default router;
