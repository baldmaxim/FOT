/**
 * Белый список Telegram и сборка сообщения: что уходит, как группируется, что строка не несёт ФИО и комментариев.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/postgres.js', () => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), withTransaction: vi.fn() }));

import type { INotification } from '../notification.service.js';
import { buildOnboardingNotifications } from '../hiring-onboarding-notify.service.js';
import { formatTelegramItem } from './telegram-outbox.service.js';
import { pickMessagePath, renderTelegramMessage } from './telegram-outbox.worker.js';

const notification = (type: string, metadata: Record<string, unknown>, body = 'Иванов Иван: комментарий'): INotification => ({
  id: 'n-1',
  user_id: 'u-1',
  type,
  title: 'Заголовок FOT',
  body,
  metadata,
  is_read: false,
  created_at: '2026-12-08T10:00:00Z',
});

describe('formatTelegramItem: белый список', () => {
  it('заявление на согласование — тип и даты, без ФИО из body', () => {
    const item = formatTelegramItem(notification('leave_request', {
      action: 'pending_approval', requestType: 'time_correction', dateLabel: '05.12.2026', path: '/leave-requests',
    }));
    expect(item).toMatchObject({
      category: 'leave', groupKey: 'leave', line: 'Корректировка табеля (05.12.2026)', path: '/leave-requests',
    });
    expect(JSON.stringify(item)).not.toContain('Иванов');
  });

  it('2-й этап «Работы в выходной» — своя группа и «Согласования»', () => {
    const item = formatTelegramItem(notification('leave_request', {
      action: 'pending_approval', stage: 2, requestType: 'work', dateLabel: '07.12.2026', path: '/approvals',
    }));
    expect(item).toMatchObject({ groupKey: 'leave-weekend', path: '/approvals', line: 'Работа в выходной/праздник (07.12.2026)' });
  });

  it('решения, отмены, чат, прочие типы — не уходят', () => {
    expect(formatTelegramItem(notification('leave_request', { action: 'approved' }))).toBeNull();
    expect(formatTelegramItem(notification('leave_request', {}))).toBeNull();
    expect(formatTelegramItem(notification('chat_message', { conversationId: 'c' }))).toBeNull();
    expect(formatTelegramItem(notification('timesheet_reminder', { stage: 'deadline', departmentName: 'ПТО' }))).toBeNull();
    expect(formatTelegramItem(notification('hiring_request', { path: '/employee/hiring' }))).toBeNull();
  });

  it('открытие периода табеля — одна группа на период, строка — отдел', () => {
    const item = formatTelegramItem(notification('timesheet_reminder', {
      stage: 'opening', period: '2026-12-1', rangeLabel: '01–15 дек. 2026', departmentName: 'Отдел ПТО', path: '/timesheet',
    }));
    expect(item).toMatchObject({ category: 'timesheet', groupKey: 'ts-open:2026-12-1', line: 'Отдел ПТО' });
    expect(item?.title).toContain('01–15 дек. 2026');
  });

  it('табель вернули: отдел или «персональная подача», комментарий не уходит', () => {
    const dept = formatTelegramItem(notification('timesheet_approval_returned', {
      departmentName: 'Отдел ПТО', personal: false, rangeLabel: '16–30 нояб. 2026', start_date: '2026-11-16', end_date: '2026-11-30',
    }, 'Вернул Петров: исправьте 18.11'));
    expect(dept).toMatchObject({ groupKey: 'ts-back:2026-11-16:2026-11-30', line: 'отдел Отдел ПТО' });
    expect(JSON.stringify(dept)).not.toContain('Петров');
    const personal = formatTelegramItem(notification('timesheet_approval_rejected', {
      personal: true, start_date: '2026-11-16', end_date: '2026-11-30',
    }));
    expect(personal?.line).toBe('ваша персональная подача');
  });

  it('бланк приёма: готовый текст из metadata.telegram — должность, дата, отдел, без ФИО', () => {
    const [created] = buildOnboardingNotifications('fill', {
      id: 7, employee_full_name: 'Сидоров Сидор Сидорович', position_title: 'Инженер ПТО',
      department_name: 'Отдел ПТО', start_date: '2026-12-15',
    }, ['u-1']);
    const item = formatTelegramItem(notification(created.type, created.metadata ?? {}, created.body));
    expect(item).toMatchObject({
      category: 'hiring',
      groupKey: 'hiring-fill',
      line: 'Инженер ПТО, выход 15.12.2026, Отдел ПТО',
      path: '/staff-control/onboarding?form=7',
    });
    expect(JSON.stringify(item)).not.toContain('Сидоров');
    // В FOT ФИО есть.
    expect(created.body).toContain('Сидоров Сидор Сидорович');
  });

  it('проверка кадров и согласование — разные пачки: Чепиков (admin) получает оба, они не склеиваются', () => {
    const form = {
      id: 7, employee_full_name: 'Сидоров С.С.', position_title: 'Инженер ПТО', department_name: null, start_date: '2026-12-15',
    };
    const [review] = buildOnboardingNotifications('hr_review', form, ['u-1']);
    const [submitted] = buildOnboardingNotifications('submitted', form, ['u-1']);
    const reviewItem = formatTelegramItem(notification(review.type, review.metadata ?? {}, review.body));
    const submittedItem = formatTelegramItem(notification(submitted.type, submitted.metadata ?? {}, submitted.body));
    expect(reviewItem).toMatchObject({ groupKey: 'hiring-hr_review', title: 'Бланк заявки на приём ждёт проверки кадров в FOT:' });
    expect(submittedItem?.groupKey).toBe('hiring-submitted');
    expect(review.body).toContain('передайте на согласование или верните на доработку');
  });

  it('«Оформлен» — только FOT, без Telegram', () => {
    const [done] = buildOnboardingNotifications('completed', {
      id: 7, employee_full_name: 'Сидоров С.С.', position_title: null, department_name: null, start_date: '2026-12-15',
    }, ['u-1']);
    expect(formatTelegramItem(notification(done.type, done.metadata ?? {}))).toBeNull();
  });

  it('автор действия себе уведомление не получает', () => {
    const items = buildOnboardingNotifications('submitted', {
      id: 7, employee_full_name: 'Сидоров С.С.', position_title: null, department_name: null, start_date: '2026-12-15',
    }, ['u-1', 'u-2', 'u-1', null], { excludeUserId: 'u-2' });
    expect(items.map(item => item.userId)).toEqual(['u-1']);
  });
});

describe('renderTelegramMessage / pickMessagePath', () => {
  it('одна строка — без маркера; несколько — списком, повторы схлопываются', () => {
    expect(renderTelegramMessage([{ title: 'T', line: 'A' }])).toBe('T\nA');
    expect(renderTelegramMessage([{ title: 'T', line: 'A' }, { title: 'T', line: 'B' }, { title: 'T', line: 'A' }]))
      .toBe('T\n• A\n• B');
  });

  it('21 отдел — одно сообщение: 10 строк и «…и ещё 11»', () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({ title: 'Открылся период', line: `Отдел ${i + 1}` }));
    const text = renderTelegramMessage(rows);
    expect(text.split('\n').filter(line => line.startsWith('• '))).toHaveLength(10);
    expect(text.endsWith('…и ещё 11')).toBe(true);
  });

  it('длинный текст обрезается до лимита Telegram', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ title: 'T', line: `${i}`.padEnd(900, 'x') }));
    expect(renderTelegramMessage(rows).length).toBeLessThanOrEqual(4000);
  });

  it('ссылка: одна на всех — она; разные бланки одной страницы — страница без параметров', () => {
    expect(pickMessagePath([{ path: '/leave-requests' }, { path: '/leave-requests' }])).toBe('/leave-requests');
    expect(pickMessagePath([{ path: '/staff-control/onboarding?form=1' }, { path: '/staff-control/onboarding?form=2' }]))
      .toBe('/staff-control/onboarding');
    expect(pickMessagePath([{ path: null }])).toBeNull();
  });
});
