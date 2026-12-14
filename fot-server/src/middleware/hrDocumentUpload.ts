import type { RequestHandler } from 'express';
import multer from 'multer';
import { HR_FILE_MAX_BYTES } from '../services/hr-documents.service.js';

const hrUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: HR_FILE_MAX_BYTES, files: 1 },
});

const MAX_MB = Math.round(HR_FILE_MAX_BYTES / (1024 * 1024));

/**
 * Приём скана «Реквизитов» (поле `file`, один файл). Ошибки multer — понятный ответ, а не 500
 * «Internal server error» из общего обработчика: больше предела — 413, прочее в форме — 400.
 * Ставить ПОСЛЕ проверок доступа и 2FA — без них файл не должен читаться в память.
 */
export const acceptHrDocumentFile: RequestHandler = (req, res, next) => {
  hrUpload.single('file')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ success: false, error: `Файл больше ${MAX_MB} МБ` });
        return;
      }
      res.status(400).json({ success: false, error: 'Приложите один файл' });
      return;
    }
    // memoryStorage ничего не пишет: прочие ошибки — разбор тела (оборванная или битая форма).
    if (err) {
      res.status(400).json({ success: false, error: 'Некорректные данные формы' });
      return;
    }
    next();
  });
};
