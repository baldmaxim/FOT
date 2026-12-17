import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from './client';

/**
 * Регресс: GET /patent-receipts* обязан обходить браузерный HTTP-кэш.
 * Глобальный `private, max-age=30` из app.ts отдавал список, снятый ДО мутации:
 * удалённый чек возвращался в таблицу на ~30 сек, и его удаляли по три раза.
 * Серверный no-store не вычищает уже прогретый у пользователя кэш — добивает
 * клиентский `cache: 'no-store'`.
 */

const okResponse = (): Response => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => ({ success: true, data: [] }),
} as unknown as Response);

const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => okResponse());

const initOf = (call: number): RequestInit => fetchMock.mock.calls[call][1] as RequestInit;
const headersOf = (call: number): Record<string, string> =>
  initOf(call).headers as Record<string, string>;

describe('shouldBypassHttpCache — чеки за патент', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('админский список идёт мимо HTTP-кэша', async () => {
    await apiClient.get('/patent-receipts?employee_id=1');
    expect(initOf(0).cache).toBe('no-store');
    expect(headersOf(0)['Cache-Control']).toBe('no-cache');
    expect(headersOf(0)['Pragma']).toBe('no-cache');
  });

  it('список ЛК рабочего идёт мимо HTTP-кэша', async () => {
    await apiClient.get('/patent-receipts/my');
    expect(initOf(0).cache).toBe('no-store');
  });

  it('соседний путь с тем же префиксом под обход не попадает', async () => {
    await apiClient.get('/patent-receipts-archive');
    expect(initOf(0).cache).toBeUndefined();
  });

  it('контроль: обычный эндпоинт кэш не обходит', async () => {
    await apiClient.get('/structure');
    expect(initOf(0).cache).toBeUndefined();
    expect(headersOf(0)['Cache-Control']).toBeUndefined();
  });

  it('мутация DELETE не трогает cache (там уже no-store от сервера)', async () => {
    await apiClient.delete('/patent-receipts/by-document/1');
    expect(initOf(0).cache).toBeUndefined();
  });
});

/**
 * Регресс: панель назначений сотрудника перечитывает вкладки сразу после «Сохранить».
 * С кэшем max-age=30 браузер отдавал состав до сохранения — добавленный подчинённый
 * висел несохранённым, и его назначали по 2–4 раза.
 */
describe('shouldBypassHttpCache — панель назначений', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '/direct-reports?manager_employee_id=1532',
    '/admin/employees/department-access',
    '/admin/employees/1532/skud-objects',
    '/admin/weekend-approvals/1532',
    '/admin/weekend-approvals/eligible',
  ])('%s идёт мимо HTTP-кэша', async (endpoint) => {
    await apiClient.get(endpoint);
    expect(initOf(0).cache).toBe('no-store');
  });

  it('справочник объектов кэш не обходит', async () => {
    await apiClient.get('/admin/skud-objects');
    expect(initOf(0).cache).toBeUndefined();
  });
});

/** Окно «Режим табелирования» (291): после «Сохранить» список «Назначено» — с сервера. */
describe('shouldBypassHttpCache — режим табелирования', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '/admin/timesheet-office',
    '/admin/timesheet-office/employees?search=%D0%A1%D0%B5%D0%BC',
    '/admin/timesheet-office/departments/11111111-1111-4111-8111-111111111111/employees',
    '/admin/timesheet-office/employees/60',
  ])('%s идёт мимо HTTP-кэша', async (endpoint) => {
    await apiClient.get(endpoint);
    expect(initOf(0).cache).toBe('no-store');
  });
});

/** Заявки на поиск: после назначения ответственного окно заявки — с сервера, не из кэша. */
describe('shouldBypassHttpCache — заявки на поиск сотрудников', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '/hiring-requests',
    '/hiring-requests/161',
    '/hiring-requests/recruiters',
    '/hiring-requests/analytics?from=2026-10-01',
  ])('%s идёт мимо HTTP-кэша', async (endpoint) => {
    await apiClient.get(endpoint);
    expect(initOf(0).cache).toBe('no-store');
  });

  it('соседний путь с тем же префиксом под обход не попадает', async () => {
    await apiClient.get('/hiring-requests-archive');
    expect(initOf(0).cache).toBeUndefined();
  });
});

/**
 * Файлы шаблонов графиков (миграция 376): после прикрепления/удаления файла список файлов и число у 📎
 * в таблице перечитываются с сервера, а не из HTTP-кэша max-age=30.
 */
describe('shouldBypassHttpCache — файлы шаблонов графиков', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('список шаблонов (files_count) идёт мимо HTTP-кэша', async () => {
    await apiClient.get('/schedules');
    expect(initOf(0).cache).toBe('no-store');
  });

  it('список файлов графика идёт мимо HTTP-кэша', async () => {
    await apiClient.get('/schedules/6f1c2d3e-4b5a-4c6d-8e7f-90a1b2c3d4e5/files');
    expect(initOf(0).cache).toBe('no-store');
  });

  it('соседние пути под обход не попадают', async () => {
    await apiClient.get('/schedules/objects');
    await apiClient.get('/schedules/resolve/15');
    await apiClient.get('/schedules/x/files/7/url?disposition=inline');
    expect(initOf(0).cache).toBeUndefined();
    expect(initOf(1).cache).toBeUndefined();
    expect(initOf(2).cache).toBeUndefined();
  });
});

/**
 * Регресс: «Файлы» в окне дня табеля. С max-age=30 список после «Вложить файл» приходил
 * из HTTP-кэша, снятый при открытии окна, — файл «не прикреплялся», и его грузили по 2–3 раза.
 */
describe('shouldBypassHttpCache — файлы дня табеля', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('список файлов дня идёт мимо HTTP-кэша', async () => {
    await apiClient.get('/timesheet/day-files?employee_id=142&work_date=2026-11-24');
    expect(initOf(0).cache).toBe('no-store');
    expect(headersOf(0)['Cache-Control']).toBe('no-cache');
  });

  it('соседний путь с тем же префиксом под обход не попадает', async () => {
    await apiClient.get('/timesheet/day-files-archive');
    expect(initOf(0).cache).toBeUndefined();
  });
});

describe('shouldBypassHttpCache — файлы корректировок', () => {
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '/timesheet/corrections/day-attachments?employee_id=142&work_date=2026-12-16',
    '/timesheet/corrections/2817/attachments',
    '/timesheet/corrections?department_id=5&year=2026&month=12',
  ])('%s идёт мимо HTTP-кэша', async (endpoint) => {
    await apiClient.get(endpoint);
    expect(initOf(0).cache).toBe('no-store');
  });

  it('заявление-источник корректировки кэш не обходит', async () => {
    await apiClient.get('/timesheet/corrections/2817/source-request');
    expect(initOf(0).cache).toBeUndefined();
  });
});
