import { Router } from 'express';

import { deductionSubkindsController as subkinds } from '../controllers/deduction-subkinds.controller.js';
import { staffDeductionDistributionsController as distributions } from '../controllers/staff-deduction-distributions.controller.js';
import { staffDeductionsController as c } from '../controllers/staff-deductions.controller.js';
import { authenticate, requirePageAccess, requireRolePageAccess } from '../middleware/auth.js';
import { noStore } from '../middleware/noStore.js';
import { acceptSupplementFiles } from '../middleware/payrollSupplementFilesUpload.js';

const router = Router();

router.use(authenticate);
// Список меняют правки на этой же вкладке: без no-store браузер 30 с отдавал бы прежний (app.ts).
router.use(noStore);

// Гарды именованными алиасами — их распознаёт `npm run audit:routes`.
const deductionsView = requirePageAccess('/staff-control/deductions', 'view');
const deductionsEdit = requirePageAccess('/staff-control/deductions', 'edit');
// Справочник видов общий с «Зарплатой»: правит только роль, персональная галочка (миграция 351) — нет.
const deductionKindsEdit = requireRolePageAccess('/staff-control/deductions', 'edit');

router.get('/', deductionsView, c.list);
router.post('/export', deductionsView, c.exportTable);
// Дерево «вид → подвиды» — то же, что у «Зарплаты» (/api/payroll/deduction-kinds), миграция 321.
router.get('/kinds', deductionsView, subkinds.listKindTree);
router.post('/kinds', deductionKindsEdit, c.addKind);
router.patch('/kinds/:id', deductionKindsEdit, c.updateKind);
router.delete('/kinds/:id', deductionKindsEdit, c.deleteKind);
router.post('/kinds/:id/subkinds', deductionKindsEdit, subkinds.add);
router.patch('/subkinds/:id', deductionKindsEdit, subkinds.update);
router.delete('/subkinds/:id', deductionKindsEdit, subkinds.remove);
router.get('/employees/search', deductionsEdit, c.searchEmployees);
// «Место» нарушения (миграция 383): объекты для окна удержания.
router.get('/objects', deductionsView, c.violationObjects);
// «Плановые удержания» (миграция 357) — те же записи, что у «Зарплаты»; by-month — развёртка по месяцам, как в расчёте.
router.get('/planned', deductionsView, c.plannedList);
router.get('/planned/by-month', deductionsView, c.plannedListByMonth);
router.post('/planned/export', deductionsView, c.plannedExport);
// Комментарий и файлы (миграция 403): multipart, как у разовой доплаты; файлы читаются в память только после гарда.
router.post('/planned', deductionsEdit, acceptSupplementFiles, c.plannedAdd);
// Окно на нескольких сотрудников (миграция 405): всё или ничего, повтор operation_id — без дублей.
router.post('/planned/batch', deductionsEdit, acceptSupplementFiles, c.plannedAddBatch);
router.patch('/planned/:id', deductionsEdit, acceptSupplementFiles, c.plannedUpdate);
router.get('/planned/:id/files/:fileId/url', deductionsView, c.plannedFileUrl);
router.delete('/planned/:id', deductionsEdit, c.plannedRemove);
// «Вернуть» удалённое (миграция 419) — право как у DELETE.
router.post('/planned/:id/restore', deductionsEdit, c.plannedRestore);
// «Питание на участок» (миграция 404): сумма участка делится по дням табеля одним документом.
router.get('/distributions/sites', deductionsEdit, distributions.sites);
router.post('/distributions/preview', deductionsEdit, distributions.preview);
router.post('/distributions/split', deductionsEdit, distributions.split);
router.post('/distributions', deductionsEdit, distributions.create);
router.get('/distributions/:id', deductionsEdit, distributions.get);
router.put('/distributions/:id', deductionsEdit, distributions.update);
router.delete('/distributions/:id', deductionsEdit, distributions.remove);
router.post('/', deductionsEdit, acceptSupplementFiles, c.add);
router.post('/batch', deductionsEdit, acceptSupplementFiles, c.addBatch);
router.patch('/:id', deductionsEdit, acceptSupplementFiles, c.update);
router.get('/:id/files/:fileId/url', deductionsView, c.fileUrl);
router.delete('/:id', deductionsEdit, c.remove);
router.post('/:id/restore', deductionsEdit, c.restore);

export default router;
