import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- Моки БД и Sigur ---
const { pgQuery, pgQueryOne, pgExecute, pgTx } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  pgQueryOne: vi.fn(),
  pgExecute: vi.fn(),
  pgTx: vi.fn(),
}));

const sig = vi.hoisted(() => ({
  getBackgroundConnectionType: vi.fn(async () => 'external'),
  getEmployeeById: vi.fn(async () => ({ id: 1 })),
  move: vi.fn(async () => undefined),
  update: vi.fn(async () => undefined),
  create: vi.fn(async () => ({ sigurEmployeeId: 1 })),
  bindCard: vi.fn(async () => undefined),
  isDryRun: vi.fn(() => false),
  getOrgSigurDeptId: vi.fn(async () => 555),
  settingsGet: vi.fn(async () => '999'),
}));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: pgExecute,
  withTransaction: pgTx,
}));
vi.mock('./sigur.service.js', () => ({
  sigurService: {
    getBackgroundConnectionType: sig.getBackgroundConnectionType,
    getEmployeeById: sig.getEmployeeById,
  },
}));
vi.mock('./sigur-live-employees-crud.service.js', () => ({
  createSigurEmployee: sig.create,
  moveSigurEmployee: sig.move,
  updateSigurEmployee: sig.update,
}));
vi.mock('./sigur-live-cards.service.js', () => ({
  assignSigurEmployeeCardBinding: sig.bindCard,
}));
vi.mock('../config/contractor.js', () => ({
  isContractorSigurDryRun: sig.isDryRun,
}));
vi.mock('./contractor-scope.service.js', () => ({
  getOrgSigurDepartmentId: sig.getOrgSigurDeptId,
  ContractorScopeError: class ContractorScopeError extends Error { status = 403; },
}));
const guard = vi.hoisted(() => ({ isStaffProfile: vi.fn(async () => false) }));
vi.mock('./contractor-staff-guard.service.js', () => ({
  isActiveStaffProfile: guard.isStaffProfile,
  StaffProtectedError: class StaffProtectedError extends Error { readonly status = 409; readonly code = 'STAFF_PROTECTED'; },
  STAFF_PASS_REVOKE_FORBIDDEN_MESSAGE: 'Профиль пропуска — действующий штатный сотрудник: в пул не возвращается',
}));
vi.mock('./settings.service.js', () => ({
  settingsService: { get: sig.settingsGet, set: vi.fn(async () => undefined) },
}));

import {
  enqueueRevoke,
  processRevokePass,
  claimRevokeTasks,
  retryRevokeSync,
  assignPoolPassesByCount,
  computeSubmissionStatus,
  MAX_REVOKE_SYNC_ATTEMPTS,
} from './contractor-pool.service.js';

const lastExecuteSql = (): string => String(pgExecute.mock.calls.at(-1)?.[0] ?? '');

beforeEach(() => {
  vi.clearAllMocks();
  sig.isDryRun.mockReturnValue(false);
  sig.getBackgroundConnectionType.mockResolvedValue('external');
  sig.getEmployeeById.mockResolvedValue({ id: 1 });
  sig.move.mockResolvedValue(undefined);
  sig.update.mockResolvedValue(undefined);
  sig.settingsGet.mockResolvedValue('999');
  pgExecute.mockResolvedValue(1);
  guard.isStaffProfile.mockResolvedValue(false);
  // withTransaction(fn) → fn(fakeClient)
  pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [] })) }),
  );
});

describe('enqueueRevoke', () => {
  it('документы держателя (вкл. СНИЛС/ИНН/КиГ) — в историю и очищаются ДО возврата в пул: другому подрядчику не уходят', async () => {
    let captured: Array<[string, unknown[]]> = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async (sql: string) => {
        if (String(sql).includes('FOR UPDATE OF p')) {
          return { rows: [{ id: 'p1', pass_number: '001', org_department_id: 'org-a', holder_name: 'Иванов',
            passport_series_number: '403934253', citizenship: 'Таджикистан', snils: '12345678900',
            has_residence_permit: false }] };
        }
        return { rows: [] };
      });
      const r = await fn({ query: q });
      captured = q.mock.calls as Array<[string, unknown[]]>;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'applied', sigur_employee_id: 5 });

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });

    const histIdx = captured.findIndex(c => String(c[0]).includes('contractor_pass_document_history'));
    const resetIdx = captured.findIndex(c => String(c[0]).includes('snils = NULL'));
    const poolIdx = captured.findIndex(c => String(c[0]).includes("status = 'in_pool'"));
    expect(histIdx).toBeGreaterThanOrEqual(0);
    expect(captured[histIdx][1][15]).toBe('holder_reset');
    expect(captured[histIdx][1][14]).toBe('u1');
    expect(String(captured[resetIdx][0])).toContain('passport_series_number = NULL');
    expect(histIdx).toBeLessThan(resetIdx);
    expect(resetIdx).toBeLessThan(poolIdx);
  });

  it('мгновенно возвращает в пул и ставит pending_revoke (есть sigur_employee_id)', async () => {
    let captured: unknown[][] = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async () => ({ rows: [] }));
      const r = await fn({ query: q });
      captured = q.mock.calls;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'applied', sigur_employee_id: 5 });

    const res = await enqueueRevoke({ passId: 'p1', userId: 'u1' });

    expect(res).toEqual({ pass_id: 'p1', pass_number: '001', status: 'returned_to_pool' });
    // UPDATE contractor_passes c параметром syncState='pending_revoke'
    const upd = captured.find(c => String(c[0]).includes("status = 'in_pool'"));
    expect(upd).toBeTruthy();
    expect(upd?.[1] as unknown[]).toContain('pending_revoke');
  });

  it('в dry-run сразу synced (синхронизировать нечего)', async () => {
    sig.isDryRun.mockReturnValue(true);
    let captured: unknown[][] = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async () => ({ rows: [] }));
      const r = await fn({ query: q });
      captured = q.mock.calls;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'assigned', sigur_employee_id: 5 });

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });
    const upd = captured.find(c => String(c[0]).includes("status = 'in_pool'"));
    expect(upd?.[1] as unknown[]).toContain('synced');
  });

  it('пересчитывает статус заявки: отзыв последнего pending → approved', async () => {
    let captured: unknown[][] = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async (sql: string) => {
        if (/FOR UPDATE/.test(sql)) return { rows: [{ submission_id: 'sub1' }] };
        if (/FROM contractor_submissions s/.test(sql)) {
          return { rows: [{ current: 'partially_applied', total: '9', pending: '0', approved: '9', rejected: '0' }] };
        }
        return { rows: [] };
      });
      const r = await fn({ query: q });
      captured = q.mock.calls;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'applied', sigur_employee_id: 5 });

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });

    const subUpd = captured.find(c => String(c[0]).includes('UPDATE contractor_submissions'));
    expect(subUpd).toBeTruthy();
    // финализация: reviewed_at не перезатираем, если уже был (COALESCE).
    expect(String(subUpd?.[0])).toContain('COALESCE(reviewed_at, now())');
    expect(subUpd?.[1]).toEqual(['approved', 'sub1']);
  });

  it('не трогает заявку, если остались pending-пропуска', async () => {
    let captured: unknown[][] = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async (sql: string) => {
        if (/FOR UPDATE/.test(sql)) return { rows: [{ submission_id: 'sub1' }] };
        if (/FROM contractor_submissions s/.test(sql)) {
          return { rows: [{ current: 'pending', total: '3', pending: '2', approved: '0', rejected: '0' }] };
        }
        return { rows: [] };
      });
      const r = await fn({ query: q });
      captured = q.mock.calls;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'submitted', sigur_employee_id: 5 });

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });

    const subUpd = captured.find(c => String(c[0]).includes('UPDATE contractor_submissions'));
    expect(subUpd).toBeUndefined();
  });

  it('пропуск без заявки (submission_id NULL) — заявку не трогает', async () => {
    let captured: unknown[][] = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async (sql: string) => {
        if (/FOR UPDATE/.test(sql)) return { rows: [{ submission_id: null }] };
        return { rows: [] };
      });
      const r = await fn({ query: q });
      captured = q.mock.calls;
      return r;
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'assigned', sigur_employee_id: 5 });

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });

    const subUpd = captured.find(c => String(c[0]).includes('UPDATE contractor_submissions'));
    expect(subUpd).toBeUndefined();
  });

  it('бросает, если пропуск уже в пуле / отозван', async () => {
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'in_pool', sigur_employee_id: 5 });
    await expect(enqueueRevoke({ passId: 'p1', userId: 'u1' })).rejects.toThrow(/уже в пуле/);

    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'revoked', sigur_employee_id: 5 });
    await expect(enqueueRevoke({ passId: 'p1', userId: 'u1' })).rejects.toThrow(/отозван/);
  });
});

describe('enqueueRevoke — rejectStaff (окно однофамильцев)', () => {
  it('профиль под блокировкой — действующий штатный → 409, пропуск в пул не уходит', async () => {
    let captured: Array<[string, unknown[]]> = [];
    pgTx.mockImplementation(async (fn: (c: { query: ReturnType<typeof vi.fn> }) => unknown) => {
      const q = vi.fn(async (sql: string) => (String(sql).includes('SELECT submission_id, sigur_employee_id')
        ? { rows: [{ submission_id: 'sub-1', sigur_employee_id: '104995' }] }
        : { rows: [] }));
      try {
        return await fn({ query: q });
      } finally {
        captured = q.mock.calls as Array<[string, unknown[]]>;
      }
    });
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '6276', status: 'applied', sigur_employee_id: 104995 });
    guard.isStaffProfile.mockResolvedValue(true);

    await expect(enqueueRevoke({ passId: 'p1', userId: 'u1', rejectStaff: true }))
      .rejects.toMatchObject({ status: 409, code: 'STAFF_PROTECTED' });
    expect(guard.isStaffProfile).toHaveBeenCalledWith(104995, expect.anything());
    expect(captured.some(c => String(c[0]).includes("status = 'in_pool'"))).toBe(false);
    expect(captured.some(c => String(c[0]).includes('contractor_pass_document_history'))).toBe(false);
  });

  it('без rejectStaff (мониторинг и прочие отзывы) правило не проверяется', async () => {
    pgQueryOne.mockResolvedValue({ id: 'p1', pass_number: '001', status: 'applied', sigur_employee_id: 5 });
    guard.isStaffProfile.mockResolvedValue(true);

    await enqueueRevoke({ passId: 'p1', userId: 'u1' });
    expect(guard.isStaffProfile).not.toHaveBeenCalled();
  });
});

describe('processRevokePass', () => {
  it('профиль стал профилем действующего штатного → failed с причиной, Sigur не трогается', async () => {
    pgQueryOne.mockResolvedValueOnce({ pass_number: '6276', status: 'in_pool', sigur_sync_state: 'revoking', sigur_employee_id: '104995' });
    guard.isStaffProfile.mockResolvedValue(true);

    await processRevokePass('p1');

    expect(guard.isStaffProfile).toHaveBeenCalledWith(104995);
    expect(sig.getEmployeeById).not.toHaveBeenCalled();
    expect(sig.move).not.toHaveBeenCalled();
    expect(sig.update).not.toHaveBeenCalled();
    expect(lastExecuteSql()).toContain("sigur_sync_state = 'failed'");
    expect(pgExecute.mock.calls.at(-1)?.[1]).toEqual(['p1', 'Профиль пропуска — действующий штатный сотрудник: в пул не возвращается']);
  });

  it('пропускает незаклеймленную строку (sigur_sync_state != revoking)', async () => {
    pgQueryOne.mockResolvedValue({ pass_number: '001', status: 'in_pool', sigur_sync_state: 'pending_revoke', sigur_employee_id: 5 });
    await processRevokePass('p1');
    expect(sig.move).not.toHaveBeenCalled();
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('переназначенный (status != in_pool) — отзыв отменяется без Sigur', async () => {
    pgQueryOne.mockResolvedValue({ pass_number: '001', status: 'assigned', sigur_sync_state: 'revoking', sigur_employee_id: 5 });
    await processRevokePass('p1');
    expect(sig.move).not.toHaveBeenCalled();
    expect(lastExecuteSql()).toContain("sigur_sync_state = 'synced'");
  });

  it('happy path: move + rename/block → synced', async () => {
    pgQueryOne.mockResolvedValue({ pass_number: '001', status: 'in_pool', sigur_sync_state: 'revoking', sigur_employee_id: 5 });
    await processRevokePass('p1');
    expect(sig.move).toHaveBeenCalledWith(5, 999, 'external');
    expect(sig.update).toHaveBeenCalled();
    expect(lastExecuteSql()).toContain("sigur_sync_state = 'synced'");
  });

  it('orphan (Sigur 422 на probe) — пропускает move, обнуляет профиль', async () => {
    pgQueryOne.mockResolvedValue({ pass_number: '001', status: 'in_pool', sigur_sync_state: 'revoking', sigur_employee_id: 5 });
    sig.getEmployeeById.mockRejectedValue({ response: { status: 422 } });
    await processRevokePass('p1');
    expect(sig.move).not.toHaveBeenCalled();
    // orphan=true → execute с параметром true (обнуление sigur_employee_id)
    expect(pgExecute.mock.calls.at(-1)?.[1]).toContain(true);
  });

  it('ошибка Sigur (не 404/422) — инкремент попыток и проброс', async () => {
    pgQueryOne.mockResolvedValue({ pass_number: '001', status: 'in_pool', sigur_sync_state: 'revoking', sigur_employee_id: 5 });
    sig.move.mockRejectedValue({ response: { status: 500 }, message: 'boom' });
    await expect(processRevokePass('p1')).rejects.toBeDefined();
    expect(lastExecuteSql()).toContain('sigur_sync_attempts = sigur_sync_attempts + 1');
    expect(pgExecute.mock.calls.at(-1)?.[1]).toContain(MAX_REVOKE_SYNC_ATTEMPTS);
  });
});

describe('claimRevokeTasks', () => {
  it('клеймит строки атомарно через FOR UPDATE SKIP LOCKED', async () => {
    pgQuery.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const ids = await claimRevokeTasks();
    expect(ids).toEqual(['a', 'b']);
    const sql = String(pgQuery.mock.calls.at(-1)?.[0]);
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).toContain("sigur_sync_state = 'revoking'");
  });
});

describe('retryRevokeSync', () => {
  it('сбрасывает failed → pending_revoke (true при затронутой строке)', async () => {
    pgExecute.mockResolvedValue(1);
    await expect(retryRevokeSync('p1')).resolves.toBe(true);
    const sql = lastExecuteSql();
    expect(sql).toContain("sigur_sync_state = 'pending_revoke'");
    expect(sql).toContain("AND sigur_sync_state = 'failed'");
  });

  it('false, если строка не была failed', async () => {
    pgExecute.mockResolvedValue(0);
    await expect(retryRevokeSync('p1')).resolves.toBe(false);
  });
});

describe('assignPoolPassesByCount', () => {
  it('назначает первые N свободных по возрастанию номера', async () => {
    sig.isDryRun.mockReturnValue(true);
    pgQuery
      .mockResolvedValueOnce([{ id: 'p1' }, { id: 'p2' }]) // выбор первых N id
      .mockResolvedValueOnce([
        { id: 'p1', pass_number: '001', sigur_employee_id: null, status: 'in_pool', sigur_sync_state: 'synced' },
        { id: 'p2', pass_number: '002', sigur_employee_id: null, status: 'in_pool', sigur_sync_state: 'synced' },
      ]);

    const res = await assignPoolPassesByCount({ count: 2, orgDepartmentId: 'org', userId: 'u1' });
    expect(res.assigned).toEqual(['001', '002']);
    const selSql = String(pgQuery.mock.calls[0]?.[0]);
    expect(selSql).toContain('ORDER BY pass_number::int ASC');
    expect(selSql).toContain('LIMIT $1');
  });

  it('пустой пул — ничего не назначает', async () => {
    pgQuery.mockResolvedValueOnce([]);
    const res = await assignPoolPassesByCount({ count: 5, orgDepartmentId: 'org', userId: 'u1' });
    expect(res).toEqual({ assigned: [], failed: [] });
  });
});

describe('computeSubmissionStatus', () => {
  it('всё одобрено, нет pending → approved', () => {
    expect(computeSubmissionStatus('partially_applied', { total: 9, pending: 0, approved: 9, rejected: 0 }))
      .toBe('approved');
  });

  it('финальный mixed (approved + rejected, нет pending) → partially_applied', () => {
    expect(computeSubmissionStatus('partially_applied', { total: 5, pending: 0, approved: 3, rejected: 2 }))
      .toBe('partially_applied');
  });

  it('часть одобрена, есть pending → partially_applied', () => {
    expect(computeSubmissionStatus('pending', { total: 5, pending: 2, approved: 3, rejected: 0 }))
      .toBe('partially_applied');
  });

  it('всё ещё pending, ничего не решено → статус без изменений', () => {
    expect(computeSubmissionStatus('pending', { total: 4, pending: 4, approved: 0, rejected: 0 }))
      .toBe('pending');
  });

  it('все пропуска ушли из заявки (total=0) → rejected', () => {
    expect(computeSubmissionStatus('partially_applied', { total: 0, pending: 0, approved: 0, rejected: 0 }))
      .toBe('rejected');
  });

  it('всё отклонено, нет pending → rejected', () => {
    expect(computeSubmissionStatus('partially_applied', { total: 3, pending: 0, approved: 0, rejected: 3 }))
      .toBe('rejected');
  });
});
