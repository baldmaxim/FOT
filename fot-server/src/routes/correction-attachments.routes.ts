import { Router } from 'express';
import multer from 'multer';
import { requireAnyPageAccess } from '../middleware/auth.js';
import { correctionAttachmentsController } from '../controllers/correction-attachments.controller.js';
import { correctionAttachmentsDaysController } from '../controllers/correction-attachments-days.controller.js';
import { noStore } from '../middleware/noStore.js';

// Подключается как sub-router в timesheet.routes.ts — authenticate уже выполнен parent-ом.
const router = Router();

// Списки файлов — только с сервера: глобальный `private, max-age=30` (app.ts) отдавал бы после
// «Приложить файл» / 🗑 список, снятый до изменения, и файл «не прикреплялся».
router.use(noStore);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

// POST /api/timesheet/corrections/attachments/bulk (multipart `file` + `adjustment_ids`)
// Один файл → один документ → ссылки на все переданные корректировки (дни) одного сотрудника.
// Регистрируется ДО параметрических роутов `/:id/...`.
router.post(
  '/attachments/bulk',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', '/employee/requests'], 'edit'),
  upload.single('file'),
  correctionAttachmentsController.uploadBulk,
);

// POST /api/timesheet/corrections/attachments/days (multipart `file` + `days` | `adjustment_ids`)
// Один файл → один документ → корректировки выбранных дней (могут быть разные сотрудники).
router.post(
  '/attachments/days',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  upload.single('file'),
  correctionAttachmentsDaysController.uploadForDays,
);

// DELETE /api/timesheet/corrections/attachments/:documentId?expected_days=N — убрать файл со всех дней.
router.delete(
  '/attachments/:documentId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  correctionAttachmentsDaysController.removeDocument,
);

// GET /api/timesheet/corrections/day-attachments?employee_id&work_date — файлы всех корректировок дня.
router.get(
  '/day-attachments',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', '/employee/requests'], 'view'),
  correctionAttachmentsDaysController.listDay,
);

// GET /api/timesheet/corrections/:id/attachments
router.get(
  '/:id/attachments',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', '/employee/requests'], 'view'),
  correctionAttachmentsController.list,
);

// GET /api/timesheet/corrections/:id/source-request — кто и когда согласовал заявление
router.get(
  '/:id/source-request',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', '/employee/requests'], 'view'),
  correctionAttachmentsController.sourceRequest,
);

// POST /api/timesheet/corrections/:id/attachments (multipart `file`)
router.post(
  '/:id/attachments',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', '/employee/requests'], 'edit'),
  upload.single('file'),
  correctionAttachmentsController.upload,
);

// DELETE /api/timesheet/corrections/:id/attachments/:attId — «Согласования → Табели». Из ЛК файлы
// корректировок не удаляют, поэтому личного ключа /employee/requests здесь нет.
router.delete(
  '/:id/attachments/:attId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  correctionAttachmentsController.remove,
);

export default router;
