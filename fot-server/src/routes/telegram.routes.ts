import { Router } from 'express';
import { telegramController } from '../controllers/telegram.controller.js';
import { authenticate } from '../middleware/auth.js';
import { noStore } from '../middleware/noStore.js';

const router = Router();

// Только своя привязка: статус опрашивается после перехода по ссылке — без кеша.
router.use(authenticate);
router.use(noStore);
router.get('/me', telegramController.me);
router.post('/link', telegramController.link);
router.delete('/link', telegramController.unlink);

export default router;
