import { Router } from 'express';

import { hiringOnboardingController as c } from '../controllers/hiring-onboarding.controller.js';
import { authenticate, requireAnyPageAccess, requirePageAccess } from '../middleware/auth.js';
import { noStore } from '../middleware/noStore.js';

const router = Router();

router.use(authenticate);
// Карточка перечитывается после каждого действия — HTTP-кеш отдал бы её до правки.
router.use(noStore);
// Флаг выключен — раздела нет (404), и у админа тоже.
router.use(c.requireEnabled);

// Вкладка: флаг + охват (отдел кадров, кадровый админ, админ, галочка ИТ, участник бланка). Права действий — в контроллере.
const guard = requirePageAccess('/staff-control/onboarding', 'view');

// «Принял оффер» и выбор руководителя ставит рекрутер заявки — вкладки бланков у него может не быть: достаточно
// доски заявок (как у всех её действий), тонкие права — по заявке в контроллере. Смену руководителя из карточки
// бланка ведут с вкладки бланков.
const offerGuard = requireAnyPageAccess(['/staff-control/hiring', '/staff-control/onboarding'], 'view');
router.get('/manager-options', offerGuard, c.managerOptions);
router.post('/', requirePageAccess('/staff-control/hiring', 'view'), c.create);

router.get('/responsible-options', guard, c.responsibleOptions);
router.get('/', guard, c.list);
router.get('/:id', guard, c.getById);
router.get('/:id/docx', guard, c.downloadDocx);
router.patch('/:id', guard, c.saveDraft);
router.post('/:id/submit', guard, c.submit);
router.post('/:id/return', guard, c.returnForm);
router.post('/:id/approve', guard, c.approve);
router.patch('/:id/responsible', guard, c.setResponsible);
router.post('/:id/complete', guard, c.complete);
router.post('/:id/cancel', guard, c.cancel);
router.patch('/:id/manager', guard, c.changeManager);

export default router;
