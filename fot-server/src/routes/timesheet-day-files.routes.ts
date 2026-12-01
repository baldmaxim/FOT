import { Router, type NextFunction, type Response } from 'express';
import { requireAnyPageAccess } from '../middleware/auth.js';
import { acceptMemoFile } from '../middleware/blacklistMemoUpload.js';
import { noStore } from '../middleware/noStore.js';
import { canManageAsHrAdmin, resolveEffectivePageAccess } from '../services/access-control.service.js';
import { isTimekeeper } from '../services/timekeeper-scope.service.js';
import { timesheetDayFilesController } from '../controllers/timesheet-day-files.controller.js';
import type { AuthenticatedRequest } from '../types/index.js';

// Подключается как sub-router в timesheet.routes.ts — authenticate уже выполнен parent-ом.
const router = Router();

// Список файлов дня — только с сервера. Глобальный `private, max-age=30` (app.ts) отдавал после
// загрузки список, снятый при открытии окна: файл «не прикреплялся», и его грузили по 2–3 раза.
router.use(noStore);

// «Файлы дня» ведут кадровый админ (и системный админ) и табельщица с правкой табеля; остальным
// ролям с правкой табеля — 403. Сотрудник — только из скоупа (canWriteEmployeeInScope в контроллере).
// Гард стоит ДО приёма файла: без права 25 МБ не читаются в память.
const requireDayFilesAccess = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (await canManageAsHrAdmin(req, '/timesheet-hr')) {
      next();
      return;
    }
    if (isTimekeeper(req) && (await resolveEffectivePageAccess(req, '/timesheet', 'edit'))) {
      next();
      return;
    }
    res.status(403).json({ success: false, error: 'Файлы дня доступны кадровому админу и табельщице' });
  } catch (err) {
    next(err);
  }
};

const DAY_FILES_PAGES = ['/timesheet-hr', '/timesheet'];

// GET /api/timesheet/day-files?employee_id=&work_date=
router.get('/', requireAnyPageAccess(DAY_FILES_PAGES, 'view'), requireDayFilesAccess, timesheetDayFilesController.list);

// POST /api/timesheet/day-files (multipart `file` + `employee_id` + `work_date`)
router.post('/', requireAnyPageAccess(DAY_FILES_PAGES, 'edit'), requireDayFilesAccess, acceptMemoFile, timesheetDayFilesController.upload);

// DELETE /api/timesheet/day-files/:documentId
router.delete('/:documentId', requireAnyPageAccess(DAY_FILES_PAGES, 'edit'), requireDayFilesAccess, timesheetDayFilesController.remove);

export default router;
