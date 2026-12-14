import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Маршрут бланка приёма (миграции 399 + 401 + 408) на настоящем PostgreSQL: «Согласовать оффер» → руководитель → проверка
// кадров → Чепиков → «Принял оффер» → руководитель ОУП назначает оформление → «Оформлен». Повторы, устаревшая версия, отмена с выбором
// статуса кандидата, кандидат и бланк одной транзакцией. Видимость, напоминания, Telegram и время — в
// hiring-onboarding-visibility.pg.test.ts. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД; таблицы — в
// своей схеме (search_path).

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'hiring_onboarding_route_pg';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, options: '-c search_path=hiring_onboarding_route_pg', max: 8 })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pg.pool!.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});

const push = vi.hoisted(() => ({ send: vi.fn(async () => []) }));
vi.mock('./push.service.js', () => ({ pushService: { sendGenericNotification: push.send } }));
vi.mock('./telegram/telegram-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./telegram/telegram-config.js')>()),
  isTelegramConfigured: () => false,
}));

import { withTransaction } from '../config/postgres.js';
import { decideOnboardingForm, OnboardingError, submitOnboardingForm } from './hiring-onboarding-actions.service.js';
import {
  closeFormsBeforeCandidateDeleteTx,
  loadOnboardingCandidateMeta,
} from './hiring-onboarding-candidate-hooks.service.js';
import {
  acceptOnboardingOffer,
  cancelOnboardingForm,
  completeOnboardingForm,
  declineOnboardingOffer,
  scheduleOnboarding,
} from './hiring-onboarding-offer.service.js';
import { passOnboardingToApprover, returnOnboardingByHr } from './hiring-onboarding-review.service.js';
import {
  actorOf,
  addCandidate,
  APPROVER,
  approvedForm,
  ASSIGNEE,
  candidateStatus,
  changeCandidateStatus,
  eventKinds,
  fillAndSubmit,
  fillSubmitAndPass,
  FIRED_ASSIGNEE,
  form,
  HR_CLERK,
  HR_HEAD,
  IT,
  MANAGER,
  OUTSIDER,
  passToApprover,
  recipientsOf,
  RECRUITER,
  resetOnboardingSchema,
  seedOnboardingPeople,
  startOffer,
  userId,
  type Q,
} from '../__tests__/hiring-onboarding.pg-fixtures.js';

const q: Q = async (sql, params) => (await pg.pool!.query(sql, params)).rows;

const sorted = (...ids: number[]): number[] => [...ids].sort((a, b) => a - b);

const SCHEDULE = { responsibleUserId: userId(HR_CLERK), date: '2027-01-19', time: '10:00' };

describe.skipIf(!PG_URL)('бланк приёма: маршрут на PostgreSQL', () => {
  beforeAll(async () => {
    await resetOnboardingSchema(q, SCHEMA);
    await seedOnboardingPeople(q);
  });

  beforeEach(() => {
    push.send.mockClear();
  });

  afterAll(async () => {
    if (pg.pool) {
      await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pg.pool.end();
    }
  });

  it('«Согласовать оффер»: кандидат «Оффер», бланк у руководителя; повтор — тот же; закрытая заявка и руководитель без входа — нет', async () => {
    const candidateId = await addCandidate(q);
    const first = await startOffer(candidateId);
    expect(first.changed).toBe(true);
    expect(await candidateStatus(q, candidateId)).toBe('offer');
    expect(await form(first.formId)).toMatchObject({
      status: 'awaiting_manager', start_date: '2027-01-20', position_title: 'Инженер ПТО', department_name: 'Отдел ПТО',
      reports_to: 'Петров Пётр Петрович', manager_user_id: userId(MANAGER), approver_user_id: null,
    });
    expect(await recipientsOf(q, first.formId, 'fill')).toEqual([MANAGER]);
    const [requestEvent] = await q(`SELECT body FROM hiring_request_events ORDER BY id DESC LIMIT 1`);
    expect(requestEvent.body).toContain('согласование оффера');

    expect(await startOffer(candidateId)).toMatchObject({ formId: first.formId, changed: false });
    expect(await recipientsOf(q, first.formId, 'fill')).toEqual([MANAGER]);
    await expect(startOffer(candidateId, '2027-01-21')).rejects.toMatchObject({ status: 409 });

    // Двойной клик в трёх вкладках — один бланк.
    const parallel = await addCandidate(q);
    const results = await Promise.all([startOffer(parallel), startOffer(parallel), startOffer(parallel)]);
    expect(new Set(results.map(r => r.formId)).size).toBe(1);

    await expect(startOffer(await addCandidate(q, 'closed'))).rejects.toMatchObject({ status: 409 });
    const noLogin = await addCandidate(q);
    await q(`UPDATE user_profiles SET is_approved = false WHERE id = $1`, [userId(OUTSIDER)]);
    await expect(startOffer(noLogin, '2027-01-20', OUTSIDER)).rejects.toMatchObject({ status: 400 });
    await q(`UPDATE user_profiles SET is_approved = true WHERE id = $1`, [userId(OUTSIDER)]);
    expect(await candidateStatus(q, noLogin)).toBe('interview');
  });

  it('весь путь: кадры передают, Чепиков решает (Фетисова — нет), возврат — снова через кадры, старая версия — 409, «Принял оффер», оформление, «Оформлен»', async () => {
    const candidateId = await addCandidate(q);
    const { formId } = await startOffer(candidateId);
    const empty = await form(formId);
    const missing = await submitOnboardingForm(formId, await actorOf(MANAGER), empty.version).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(OnboardingError);
    expect((missing as OnboardingError).data.missing).toEqual(expect.arrayContaining(['2. Характер договора']));

    // Отправка — на проверку кадрам: всем кадровым админам и админам (Чепиков — admin, тоже), согласующему пока ничего.
    await fillAndSubmit(formId);
    const inReview = await form(formId);
    expect(inReview).toMatchObject({ status: 'hr_review', approver_user_id: null });
    expect(inReview.submitted_at).not.toBeNull();
    expect(await recipientsOf(q, formId, 'hr_review')).toEqual(sorted(HR_CLERK, APPROVER, HR_HEAD));
    expect(await recipientsOf(q, formId, 'submitted')).toEqual([]);
    expect((await submitOnboardingForm(formId, await actorOf(MANAGER), 'старая')).changed).toBe(false);
    // До проверки кадров согласующий не решает; передать могут только кадры.
    await expect(decideOnboardingForm(formId, await actorOf(APPROVER), inReview.version, 'approve'))
      .rejects.toMatchObject({ status: 409 });
    for (const who of [MANAGER, RECRUITER, OUTSIDER]) {
      await expect(passOnboardingToApprover(formId, await actorOf(who), inReview.version)).rejects.toMatchObject({ status: 403 });
    }

    await passOnboardingToApprover(formId, await actorOf(HR_CLERK), inReview.version);
    expect((await passOnboardingToApprover(formId, await actorOf(HR_CLERK), 'старая')).changed).toBe(false);
    // Второй проверяющий из старого окна — 409, а не второй «Передать».
    await expect(passOnboardingToApprover(formId, await actorOf(HR_HEAD), inReview.version))
      .rejects.toMatchObject({ status: 409 });
    const submitted = await form(formId);
    expect(submitted).toMatchObject({
      status: 'submitted', approver_user_id: userId(APPROVER), approver_name: 'Чепиков Павел Владимирович',
    });
    expect(await recipientsOf(q, formId, 'submitted')).toEqual([APPROVER]);
    expect((await submitOnboardingForm(formId, await actorOf(MANAGER), 'старая')).changed).toBe(false);

    // Фетисова — admin, но не согласующий; руководитель бланка — тоже нет.
    const hrHead = await actorOf(HR_HEAD);
    expect(hrHead.isApprover).toBe(false);
    await expect(decideOnboardingForm(formId, hrHead, submitted.version, 'approve')).rejects.toMatchObject({ status: 403 });
    await expect(decideOnboardingForm(formId, await actorOf(MANAGER), submitted.version, 'approve'))
      .rejects.toMatchObject({ status: 403 });

    const approver = await actorOf(APPROVER);
    await decideOnboardingForm(formId, approver, submitted.version, 'return', 'Уточните график');
    expect(await recipientsOf(q, formId, 'returned')).toEqual([MANAGER]);
    // Рекрутеры — создатель и назначенная; уволенный назначенный — нет.
    expect(await recipientsOf(q, formId, 'returned_info')).toEqual(sorted(RECRUITER, ASSIGNEE));
    expect((await decideOnboardingForm(formId, approver, 'старая', 'return', 'Уточните график')).changed).toBe(false);

    // Исправленный бланк — снова к кадрам, не сразу Чепикову.
    await submitOnboardingForm(formId, await actorOf(MANAGER), (await form(formId)).version);
    expect((await form(formId)).status).toBe('hr_review');
    // Решение из окна, открытого до возврата, — 409: бланк уже другой.
    await expect(decideOnboardingForm(formId, approver, submitted.version, 'approve'))
      .rejects.toMatchObject({ status: 409, data: { code: 'stale' } });
    await passToApprover(formId, HR_HEAD);
    await decideOnboardingForm(formId, approver, (await form(formId)).version, 'approve');
    expect((await decideOnboardingForm(formId, approver, 'старая', 'approve')).changed).toBe(false);
    expect(await recipientsOf(q, formId, 'approved')).toEqual(sorted(RECRUITER, ASSIGNEE, MANAGER));
    expect(await candidateStatus(q, candidateId)).toBe('offer');

    // Ответ кандидата — рекрутер; уволенный назначенный и руководитель — нет.
    const approved = await form(formId);
    await expect(acceptOnboardingOffer(formId, await actorOf(FIRED_ASSIGNEE), approved.version, '2027-01-20'))
      .rejects.toMatchObject({ status: 403 });
    await expect(acceptOnboardingOffer(formId, await actorOf(MANAGER), approved.version, '2027-01-20'))
      .rejects.toMatchObject({ status: 403 });
    await acceptOnboardingOffer(formId, await actorOf(ASSIGNEE), approved.version, '2027-01-25');
    expect((await acceptOnboardingOffer(formId, await actorOf(ASSIGNEE), 'старая', '2027-01-25')).changed).toBe(false);
    const accepted = await form(formId);
    expect(accepted).toMatchObject({ status: 'offer_accepted', start_date: '2027-01-25' });
    expect(accepted.offer_accepted_at).not.toBeNull();
    expect(await candidateStatus(q, candidateId)).toBe('accepted');
    expect(await recipientsOf(q, formId, 'offer_accepted')).toEqual([HR_HEAD]);

    // Оформление назначает руководитель ОУП; руководитель бланка — нет; кадровик — только из отдела кадров.
    await expect(scheduleOnboarding(formId, await actorOf(MANAGER), accepted.version, SCHEDULE))
      .rejects.toMatchObject({ status: 403 });
    await expect(scheduleOnboarding(formId, hrHead, accepted.version, { ...SCHEDULE, responsibleUserId: userId(OUTSIDER) }))
      .rejects.toMatchObject({ status: 400 });
    await scheduleOnboarding(formId, hrHead, accepted.version, SCHEDULE);
    expect((await scheduleOnboarding(formId, hrHead, 'старая', SCHEDULE)).changed).toBe(false);
    expect(await form(formId)).toMatchObject({
      status: 'scheduled', onboarding_at: '2027-01-19 10:00', responsible_user_id: userId(HR_CLERK),
    });
    expect(await recipientsOf(q, formId, 'assigned')).toEqual([HR_CLERK]);
    expect(await recipientsOf(q, formId, 'scheduled')).toEqual(sorted(RECRUITER, ASSIGNEE, IT));
    const [assigned] = await q(
      `SELECT body FROM notifications WHERE type = 'hiring_onboarding_assigned' AND metadata->>'formId' = $1`,
      [String(formId)],
    );
    expect(assigned.body).toContain('Оформление 19.01.2027 в 10:00');

    const scheduled = await form(formId);
    await expect(completeOnboardingForm(formId, await actorOf(MANAGER), scheduled.version)).rejects.toMatchObject({ status: 403 });
    await completeOnboardingForm(formId, await actorOf(HR_CLERK), scheduled.version);
    expect((await completeOnboardingForm(formId, await actorOf(HR_CLERK), 'старая')).changed).toBe(false);
    expect(await recipientsOf(q, formId, 'completed')).toEqual(sorted(RECRUITER, ASSIGNEE, MANAGER));
    expect(await eventKinds(q, formId)).toEqual([
      'created', 'submitted', 'hr_checked', 'returned', 'submitted', 'hr_checked', 'approved', 'offer_accepted',
      'date_changed', 'scheduled', 'completed',
    ]);

    // Оформлен: новый бланк не завести, статус кандидата не сменить, бланк не отменить.
    await expect(startOffer(candidateId)).rejects.toMatchObject({ status: 409 });
    await expect(changeCandidateStatus(candidateId, 'reserve')).rejects.toMatchObject({ status: 409 });
    expect(await candidateStatus(q, candidateId)).toBe('accepted');
    await expect(cancelOnboardingForm(formId, hrHead, (await form(formId)).version, 'поздно', 'reject'))
      .rejects.toMatchObject({ status: 409 });
  });

  it('«Не согласовать»: бланк закрыт, итог в строке кандидата; новый бланк заполнен прежним', async () => {
    const candidateId = await addCandidate(q);
    const { formId } = await startOffer(candidateId);
    await fillSubmitAndPass(formId);
    await decideOnboardingForm(formId, await actorOf(APPROVER), (await form(formId)).version, 'reject', 'Вилка выше бюджета');
    expect(await form(formId)).toMatchObject({ status: 'rejected', return_comment: 'Вилка выше бюджета' });
    expect(await recipientsOf(q, formId, 'rejected')).toEqual(sorted(RECRUITER, ASSIGNEE, MANAGER));
    expect(await candidateStatus(q, candidateId)).toBe('offer');

    const [candidateRow] = await q(`SELECT request_id::int AS id FROM hiring_candidates WHERE id = $1`, [candidateId]);
    expect((await loadOnboardingCandidateMeta(candidateRow.id)).onboarding_forms).toEqual([expect.objectContaining({
      candidate_id: candidateId, form_id: formId, status: 'rejected', closed_note: 'Вилка выше бюджета',
    })]);

    const again = await startOffer(candidateId, '2027-02-01');
    expect(again.formId).not.toBe(formId);
    expect(await form(again.formId)).toMatchObject({
      status: 'awaiting_manager', start_date: '2027-02-01', salary_main: '110000.55', contract_type: 'labor',
      work_time_from: '09:00', return_comment: null, approver_user_id: null,
    });
    const [created] = await q(`SELECT body FROM hiring_onboarding_events WHERE form_id = $1 AND kind = 'created'`, [again.formId]);
    expect(created.body).toContain(`Заполнен по бланку №${formId}`);
    expect((await loadOnboardingCandidateMeta(candidateRow.id)).onboarding_forms[0])
      .toMatchObject({ form_id: again.formId, status: 'awaiting_manager', closed_note: null });
  });

  it('«Отказался»: кандидат «Отказ», руководителю — оповещение; повтор — без изменений', async () => {
    const { candidateId, formId } = await approvedForm(q);
    const recruiter = await actorOf(RECRUITER);
    await declineOnboardingOffer(formId, recruiter, (await form(formId)).version, 'Выбрал другую компанию');
    expect((await declineOnboardingOffer(formId, recruiter, 'старая', 'Выбрал другую компанию')).changed).toBe(false);
    expect(await form(formId)).toMatchObject({ status: 'cancelled', cancel_reason: 'Выбрал другую компанию' });
    expect(await candidateStatus(q, candidateId)).toBe('reject');
    expect(await recipientsOf(q, formId, 'offer_declined')).toEqual([MANAGER]);
    expect((await eventKinds(q, formId)).at(-1)).toBe('offer_declined');
  });

  it('отмена на каждом шаге: статус кандидата выбирает отменяющий, адресаты — по шагу', async () => {
    const recruiter = await actorOf(RECRUITER);
    const hrHead = await actorOf(HR_HEAD);

    // У руководителя → «Резерв»: только руководителю.
    const a = await addCandidate(q);
    const atManager = (await startOffer(a)).formId;
    await expect(cancelOnboardingForm(atManager, await actorOf(OUTSIDER), (await form(atManager)).version, 'x', 'reserve'))
      .rejects.toMatchObject({ status: 403 });
    await cancelOnboardingForm(atManager, recruiter, (await form(atManager)).version, 'Выход отложен', 'reserve');
    expect((await cancelOnboardingForm(atManager, recruiter, 'старая', 'Выход отложен', 'reserve')).changed).toBe(false);
    expect(await candidateStatus(q, a)).toBe('reserve');
    expect(await recipientsOf(q, atManager, 'cancelled')).toEqual([MANAGER]);

    // На проверке у кадров → «Резерв»: только руководителю (кадры увидят статус в списке).
    const r = await addCandidate(q);
    const atHr = (await startOffer(r)).formId;
    await fillAndSubmit(atHr);
    await cancelOnboardingForm(atHr, recruiter, (await form(atHr)).version, 'Выход отложен', 'reserve');
    expect(await recipientsOf(q, atHr, 'cancelled')).toEqual([MANAGER]);

    // На согласовании → «Оффер — переоформить»: руководителю и согласующему; новый бланк — сразу.
    const b = await addCandidate(q);
    const atApprover = (await startOffer(b)).formId;
    await fillSubmitAndPass(atApprover);
    await cancelOnboardingForm(atApprover, recruiter, (await form(atApprover)).version, 'Изменились условия', 'offer');
    expect(await candidateStatus(q, b)).toBe('offer');
    expect(await recipientsOf(q, atApprover, 'cancelled')).toEqual(sorted(MANAGER, APPROVER));
    expect((await startOffer(b)).changed).toBe(true);

    // После «Принял оффер» → «Отказ»: руководителю, руководителю ОУП, рекрутерам (кроме отменившего); ИТ — нет.
    const accepted = await approvedForm(q);
    await acceptOnboardingOffer(accepted.formId, recruiter, (await form(accepted.formId)).version, '2027-01-20');
    await cancelOnboardingForm(accepted.formId, recruiter, (await form(accepted.formId)).version, 'Не вышел', 'reject');
    expect(await candidateStatus(q, accepted.candidateId)).toBe('reject');
    expect(await recipientsOf(q, accepted.formId, 'cancelled')).toEqual(sorted(ASSIGNEE, MANAGER, HR_HEAD));

    // После назначения (отменяет руководитель ОУП) → «Резерв»: ещё кадровику и ИТ.
    const scheduled = await approvedForm(q);
    await acceptOnboardingOffer(scheduled.formId, recruiter, (await form(scheduled.formId)).version, '2027-01-20');
    await scheduleOnboarding(scheduled.formId, hrHead, (await form(scheduled.formId)).version, SCHEDULE);
    await cancelOnboardingForm(scheduled.formId, hrHead, (await form(scheduled.formId)).version, 'Перенос старта', 'reserve');
    expect(await candidateStatus(q, scheduled.candidateId)).toBe('reserve');
    expect(await recipientsOf(q, scheduled.formId, 'cancelled')).toEqual(sorted(HR_CLERK, RECRUITER, ASSIGNEE, MANAGER, IT));
    const [event] = await q(
      `SELECT body FROM hiring_onboarding_events WHERE form_id = $1 AND kind = 'cancelled'`,
      [scheduled.formId],
    );
    expect(event.body).toBe('Причина: Перенос старта. Кандидат → «Резерв»');
  });

  it('кандидат на доске: «Оффер»/«Принят» руками — 409 при флаге; уход с «Оффер» закрывает бланк той же транзакцией', async () => {
    const candidateId = await addCandidate(q);
    await expect(changeCandidateStatus(candidateId, 'offer')).rejects.toMatchObject({ status: 409 });
    await expect(changeCandidateStatus(candidateId, 'accepted')).rejects.toMatchObject({ status: 409 });
    expect(await candidateStatus(q, candidateId)).toBe('interview');

    const { formId } = await startOffer(candidateId);
    // Сбой записи бланка откатывает и правку кандидата.
    await q(`ALTER TABLE hiring_onboarding_events ADD CONSTRAINT tmp_no_cancel CHECK (kind <> 'cancelled') NOT VALID`);
    try {
      await expect(changeCandidateStatus(candidateId, 'reserve')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await q(`ALTER TABLE hiring_onboarding_events DROP CONSTRAINT tmp_no_cancel`);
    }
    expect(await candidateStatus(q, candidateId)).toBe('offer');
    expect((await form(formId)).status).toBe('awaiting_manager');

    const sent = await changeCandidateStatus(candidateId, 'reserve');
    expect(sent.map(row => row.type)).toEqual(['hiring_onboarding_cancelled']);
    expect(await candidateStatus(q, candidateId)).toBe('reserve');
    expect(await form(formId)).toMatchObject({ status: 'cancelled', cancel_reason: 'Кандидат переведён в «Резерв»' });

    // Флаг выключен — доска как раньше: «Оффер» ставится руками.
    await q(`UPDATE system_settings SET value = 'false' WHERE key = 'hiring_onboarding_enabled'`);
    try {
      await changeCandidateStatus(candidateId, 'offer');
      expect(await candidateStatus(q, candidateId)).toBe('offer');
    } finally {
      await q(`UPDATE system_settings SET value = 'true' WHERE key = 'hiring_onboarding_enabled'`);
    }
  });

  it('удаление кандидата: живой бланк отменяется в той же транзакции', async () => {
    const candidateId = await addCandidate(q);
    const { formId } = await startOffer(candidateId);
    await withTransaction(async (client) => {
      await closeFormsBeforeCandidateDeleteTx(client, candidateId, userId(RECRUITER));
      await client.query(`DELETE FROM hiring_candidates WHERE id = $1`, [candidateId]);
    });
    expect(await form(formId)).toMatchObject({ status: 'cancelled', candidate_id: null, cancel_reason: 'Кандидат удалён из заявки' });
  });

  it('параллельно «Принял оффер» и перевод кандидата в «Резерв» — «Резерв» только с закрытым бланком', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { candidateId, formId } = await approvedForm(q);
      const version = (await form(formId)).version;
      const recruiter = await actorOf(RECRUITER);
      await Promise.allSettled([
        acceptOnboardingOffer(formId, recruiter, version, '2027-01-20'),
        changeCandidateStatus(candidateId, 'reserve'),
      ]);
      expect(await candidateStatus(q, candidateId)).toBe('reserve');
      expect((await form(formId)).status).toBe('cancelled');
    }
  });

  it('кадры возвращают на доработку: руководителю и рекрутерам, повтор — без изменений; исправленный — снова к кадрам', async () => {
    const { formId } = await startOffer(await addCandidate(q));
    await fillAndSubmit(formId);
    const inReview = await form(formId);
    await expect(returnOnboardingByHr(formId, await actorOf(MANAGER), inReview.version, 'Уточните оклад'))
      .rejects.toMatchObject({ status: 403 });

    const hrHead = await actorOf(HR_HEAD);
    await returnOnboardingByHr(formId, hrHead, inReview.version, 'Уточните оклад');
    expect((await returnOnboardingByHr(formId, hrHead, 'старая', 'Уточните оклад')).changed).toBe(false);
    expect(await form(formId)).toMatchObject({
      status: 'returned', decided_by: userId(HR_HEAD), decided_by_name: 'Фетисова Александра Александровна',
      return_comment: 'Уточните оклад', approver_user_id: null,
    });
    expect(await recipientsOf(q, formId, 'returned')).toEqual([MANAGER]);
    expect(await recipientsOf(q, formId, 'returned_info')).toEqual(sorted(RECRUITER, ASSIGNEE));
    // Вернули — «Передать» по старому окну уже нельзя.
    await expect(passOnboardingToApprover(formId, await actorOf(HR_CLERK), inReview.version))
      .rejects.toMatchObject({ status: 409 });

    await submitOnboardingForm(formId, await actorOf(MANAGER), (await form(formId)).version);
    expect((await form(formId)).status).toBe('hr_review');
    expect(await eventKinds(q, formId)).toEqual(['created', 'submitted', 'returned', 'submitted']);
  });

  it('двое проверяющих нажали «Передать» разом — одна передача, одно событие, одно уведомление согласующему', async () => {
    const { formId } = await startOffer(await addCandidate(q));
    await fillAndSubmit(formId);
    const version = (await form(formId)).version;
    const results = await Promise.allSettled([
      passOnboardingToApprover(formId, await actorOf(HR_CLERK), version),
      passOnboardingToApprover(formId, await actorOf(HR_HEAD), version),
    ]);
    expect(results.filter(r => r.status === 'fulfilled' && r.value.changed)).toHaveLength(1);
    const failed = results.filter(r => r.status === 'rejected');
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    expect((await form(formId)).status).toBe('submitted');
    expect((await eventKinds(q, formId)).filter(kind => kind === 'hr_checked')).toHaveLength(1);
    expect(await recipientsOf(q, formId, 'submitted')).toEqual([APPROVER]);
  });

  it('руководитель бланка — сам согласующий: после проверки кадров сразу «Оффер согласован»; согласующего нет — 409 при передаче', async () => {
    const { formId } = await startOffer(await addCandidate(q), '2027-01-20', APPROVER);
    await fillAndSubmit(formId, APPROVER);
    expect((await form(formId)).status).toBe('hr_review');
    expect(await recipientsOf(q, formId, 'hr_review')).toEqual(sorted(HR_CLERK, HR_HEAD));

    await passToApprover(formId, HR_CLERK);
    expect(await form(formId)).toMatchObject({
      status: 'approved', decided_by: userId(APPROVER), approver_user_id: userId(APPROVER),
    });
    expect(await eventKinds(q, formId)).toEqual(['created', 'submitted', 'hr_checked', 'approved']);
    expect(await recipientsOf(q, formId, 'approved')).toEqual(sorted(RECRUITER, ASSIGNEE, APPROVER));
    expect(await recipientsOf(q, formId, 'submitted')).toEqual([]);

    await q(`UPDATE system_settings SET value = '999999' WHERE key = 'hiring_onboarding_approver_employee_id'`);
    try {
      const other = (await startOffer(await addCandidate(q))).formId;
      await fillAndSubmit(other);
      expect((await form(other)).status).toBe('hr_review');
      await expect(passToApprover(other)).rejects.toMatchObject({ status: 409 });
      expect((await form(other)).status).toBe('hr_review');
    } finally {
      await q(`UPDATE system_settings SET value = '2063' WHERE key = 'hiring_onboarding_approver_employee_id'`);
    }
  });
});
