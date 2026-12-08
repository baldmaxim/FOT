import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../types/index.js';

const { listMock, setMock } = vi.hoisted(() => ({ listMock: vi.fn(), setMock: vi.fn() }));
vi.mock('../services/skud-presence-customer-orgs.service.js', () => ({
  listCustomerOrgs: listMock,
  setCustomerOrgs: setMock,
}));

const { skudPresenceCustomerOrgsController, MAX_CUSTOMER_ORG_IDS } = await import('./skud-presence-customer-orgs.controller.js');

const ORG = '00000000-0000-0000-0000-000000000021';

const makeRes = () => {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
};

const makeReq = (body: unknown, user: { id: string } | null = { id: 'u-1' }) => (
  { body, user } as unknown as AuthenticatedRequest
);

beforeEach(() => {
  listMock.mockReset();
  setMock.mockReset();
});

describe('PUT /skud/presence-customer-orgs', () => {
  it('сохраняет набор и отдаёт список после сохранения', async () => {
    const orgs = [{ id: ORG, name: 'Стройинвест ООО', is_customer: true }];
    setMock.mockResolvedValue({ changed: true, orgs });
    const req = makeReq({ org_ids: [ORG] });
    const res = makeRes();

    await skudPresenceCustomerOrgsController.save(req, res);

    expect(setMock).toHaveBeenCalledWith([ORG], { req, userId: 'u-1' });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: orgs, changed: true });
  });

  it.each([
    ['не uuid', { org_ids: ['abc'] }],
    ['не массив', { org_ids: ORG }],
    ['нет org_ids', {}],
    ['лишнее поле', { org_ids: [], extra: 1 }],
    ['больше предела', { org_ids: Array.from({ length: MAX_CUSTOMER_ORG_IDS + 1 }, () => ORG) }],
  ])('кривое тело (%s) — 400, сервис не вызывается', async (_label, body) => {
    const res = makeRes();
    await skudPresenceCustomerOrgsController.save(makeReq(body), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('без пользователя — 401', async () => {
    const res = makeRes();
    await skudPresenceCustomerOrgsController.save(makeReq({ org_ids: [] }, null), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('ошибка БД — 500 без подробностей', async () => {
    setMock.mockRejectedValue(new Error('connection reset'));
    const res = makeRes();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await skudPresenceCustomerOrgsController.save(makeReq({ org_ids: [ORG] }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Не удалось сохранить организации заказчиков' });
  });
});

describe('GET /skud/presence-customer-orgs', () => {
  it('отдаёт подрядные организации с отметкой', async () => {
    listMock.mockResolvedValue([{ id: ORG, name: 'Стройинвест ООО', is_customer: false }]);
    const res = makeRes();

    await skudPresenceCustomerOrgsController.list(makeReq(undefined), res);

    expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: ORG, name: 'Стройинвест ООО', is_customer: false }] });
  });
});
