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

// «Согласовать оффер» и выбор руководителя — рекрутер заявки: вкладки бланков у него может не быть, достаточно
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
// Проверка кадров перед согласующим (миграция 408).
router.post('/:id/hr-pass', guard, c.hrPass);
router.post('/:id/hr-return', guard, c.hrReturn);
// Решение согласующего (миграция 401).
router.post('/:id/approve', guard, c.approve);
router.post('/:id/return', guard, c.returnForm);
router.post('/:id/reject', guard, c.reject);
// Ответ кандидата и дата выхода — рекрутер заявки.
router.post('/:id/offer-accepted', guard, c.offerAccepted);
router.post('/:id/offer-declined', guard, c.offerDeclined);
router.patch('/:id/start-date', guard, c.changeStartDate);
// Оформление — руководитель ОУП.
router.post('/:id/schedule', guard, c.schedule);
router.post('/:id/complete', guard, c.complete);
router.post('/:id/cancel', guard, c.cancel);
router.patch('/:id/manager', guard, c.changeManager);

export default router;
