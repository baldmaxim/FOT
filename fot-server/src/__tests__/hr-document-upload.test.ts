import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { acceptHrDocumentFile } from '../middleware/hrDocumentUpload.js';
import { HR_FILE_MAX_BYTES } from '../services/hr-documents.service.js';

/**
 * Приём скана «Реквизитов»: предел 25 МБ во всех слотах; ошибка multer — понятный
 * 413/400, а не 500 «Internal server error» из общего обработчика app.ts.
 */

const MB = 1024 * 1024;

const buildApp = (handler: express.RequestHandler): express.Express => {
  const app = express();
  app.post('/upload', acceptHrDocumentFile, handler);
  // Как в app.ts: всё, что дошло сюда, — 500 «Internal server error».
  app.use((_err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ success: false, error: 'Internal server error' });
  });
  return app;
};

describe('приём скана «Реквизитов»', () => {
  it('предел — 25 МБ', () => {
    expect(HR_FILE_MAX_BYTES).toBe(25 * MB);
  });

  it('файл 12 МБ (больше прежних 10) доходит до обработчика', async () => {
    const app = buildApp((req, res) => { res.json({ size: req.file?.size ?? 0, type: req.body.type }); });

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.alloc(12 * MB, 1), 'иные.pdf')
      .field('type', 'other');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ size: 12 * MB, type: 'other' });
  });

  it('файл больше 25 МБ → 413 «Файл больше 25 МБ», обработчик не вызывается', async () => {
    const handler = vi.fn((_req: express.Request, res: express.Response) => { res.json({ ok: true }); });
    const app = buildApp(handler);

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.alloc(25 * MB + 1), 'большой.pdf');

    expect(res.status).toBe(413);
    expect(res.body).toEqual({ success: false, error: 'Файл больше 25 МБ' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('два файла → 400, а не 500', async () => {
    const handler = vi.fn((_req: express.Request, res: express.Response) => { res.json({ ok: true }); });
    const app = buildApp(handler);

    const res = await request(app)
      .post('/upload')
      .attach('file', Buffer.from('%PDF-1'), 'a.pdf')
      .attach('file', Buffer.from('%PDF-1'), 'b.pdf');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Приложите один файл');
    expect(handler).not.toHaveBeenCalled();
  });

  it('файл в чужом поле → 400', async () => {
    const app = buildApp((_req, res) => { res.json({ ok: true }); });

    const res = await request(app).post('/upload').attach('document', Buffer.from('%PDF-1'), 'a.pdf');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Приложите один файл');
  });

  it('оборванная форма → 400 «Некорректные данные формы»', async () => {
    const app = buildApp((_req, res) => { res.json({ ok: true }); });

    const res = await request(app)
      .post('/upload')
      .set('Content-Type', 'multipart/form-data; boundary=XYZ')
      .send('--XYZ\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Некорректные данные формы');
  });

  it('обе загрузки (карточка и мастер) принимают файл этим middleware и после гардов доступа', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const routes = readFileSync(path.resolve(here, '../routes/hr-profiles.routes.ts'), 'utf8');
    const lines = routes.split('\n');
    const employeeRoute = lines.find(line => line.includes("router.post('/:employeeId/documents',"));
    const draftRoute = lines.find(line => line.includes("router.post('/drafts/:draftId/documents',"));

    expect(employeeRoute).toContain('...editOrDocuments, acceptHrDocumentFile, hrDocumentsController.uploadForEmployee');
    expect(draftRoute).toContain('...edit, acceptHrDocumentFile, hrDocumentsController.uploadForDraft');
    expect(routes).not.toContain('multer');
  });
});
