/**
 * Разовая блокировка пропусков ЭСТ и Форум-столицы на 17.12.2026 03:00 – 22.12.2026 03:00 МСК.
 * Логика — src/services/contractor-org-block-period.*.ts (там же тесты), здесь — аргументы, lease и отчёт.
 *
 * Cron раз в час с --apply: фазу скрипт выбирает по часам МСК (до периода — ничего, в период —
 * блокировка и доблокировка, после — снятие и сверка), после «сверка закрыта» сразу выходит.
 *
 * Запуск (из каталога с рабочим .env):
 *   npx tsx scripts/contractor-org-block-period.ts --phase block     (проверка: кого заблокирует, без записи)
 *   npx tsx scripts/contractor-org-block-period.ts --phase unblock   (проверка снятия, без записи)
 *   npx tsx scripts/contractor-org-block-period.ts --apply           (по cron: фаза по времени)
 *   npx tsx scripts/contractor-org-block-period.ts --apply --phase unblock --emergency  (досрочное снятие)
 *
 * Коды возврата: 0 — готово, 1 — ошибки или неподтверждённые (смотреть отчёт), 2 — ошибка запуска.
 */
import {
  runOrgBlockPeriod,
  type IOrgBlockItem,
  type IOrgBlockReport,
} from '../src/services/contractor-org-block-period.service.js';
import type { OrgBlockPhase } from '../src/services/contractor-org-block-period.rules.js';
import {
  getSigurRuntimeOwner,
  releaseSigurRuntimeLease,
  startSigurRuntimeLeaseHeartbeat,
  tryAcquireSigurRuntimeLease,
} from '../src/services/sigur-runtime-state.service.js';
import { closeDb } from '../src/config/postgres.js';

const LEASE_KEY = 'contractor_org_block_period';
const LEASE_TTL_SECONDS = 600;

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);
const flagValue = (name: string): string | null => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
};

const LABELS: Record<string, string> = {
  block: 'будет заблокирован',
  retry_block: 'повтор блокировки (запись уже есть)',
  reason_only: 'дописать причину (заблокирован, одобрение не дошло до Sigur)',
  open: 'НЕ ПОДТВЕРЖДЁН: чей блок — неизвестно, решить вручную',
  'skip:inside': 'на объекте — блок после выхода',
  'skip:ours': 'уже заблокирован скриптом',
  'skip:blocked_before': 'заблокирован до периода — не трогаем',
  'skip:blocked_by_other': 'заблокирован другими — не трогаем',
  'skip:manual_exception': 'исключение: разблокирован вручную',
  'skip:manual_unblock_not_applied': '«Разблокировать» не дошло до Sigur — нажать ещё раз',
  'skip:slot': 'слот пропуска без держателя / ждёт одобрения',
  'skip:moved': 'не в отделе организации',
  'skip:unknown_state': 'Sigur не сообщил состояние',
  'skip:staff': 'штатный — не трогаем',
  'skip:fired': 'уволен / в архиве — не трогаем',
  'skip:blacklist': 'чёрный список — не трогаем',
  unblock: 'будет разблокирован',
  retry_unblock: 'повтор разблокировки',
  confirm_unblock: 'разблокирован — подтвердить',
  record_unblock: 'уже разблокирован — записать снятие',
  compensate: 'сменился держатель — заблокировать до одобрения',
  'done:unblocked': 'снят',
  'done:never_blocked': 'не блокировался',
  'done:unblocked_elsewhere': 'разблокирован не скриптом',
  'done:profile_deleted': 'профиль удалён в Sigur',
  'keep:blocked_by_other': 'оставлен: заблокирован другими после скрипта',
  'keep:blocked_after_unblock': 'оставлен: заблокирован после снятия',
  'keep:holder_changed': 'оставлен: сменился держатель',
  'keep:pass_not_applied': 'оставлен: пропуск не активен (пул / ждёт одобрения)',
  'keep:became_pass': 'оставлен: профиль стал пропуском портала',
  'keep:moved': 'оставлен: ушёл из отдела организации',
  'keep:staff': 'оставлен: штатный',
  'keep:fired': 'оставлен: уволен / в архиве',
  'keep:blacklist': 'оставлен: чёрный список',
  'open:unconfirmed_block': 'НЕ ПОДТВЕРЖДЁН блок — решить вручную',
  'open:unknown_state': 'Sigur не сообщил состояние',
};

const label = (key: string): string => LABELS[key] ?? key;

const itemLine = (item: IOrgBlockItem): string =>
  `  ${item.passNumber ? `№ ${item.passNumber}` : 'без №'} | ${item.name} | sigur ${item.sigurId}`
  + `${item.outcome ? ` → ${item.outcome}` : ''}${item.error ? ` (${item.error})` : ''}`;

const isProblem = (item: IOrgBlockItem): boolean =>
  item.outcome === 'failed' || item.decision.startsWith('open') || (item.outcome ?? '').startsWith('changed:open');

const printReport = (report: IOrgBlockReport): void => {
  console.log(`[org-block] ${report.now} фаза: ${report.phase}, ${report.dryRun ? 'ПРОВЕРКА (без записи)' : 'ЗАПИСЬ'}, runId ${report.runId}`);
  if (report.phase === 'closed') {
    console.log(`Сверка закрыта ${report.closedAt}. Строку cron можно убрать.`);
    return;
  }
  if (report.phase === 'before') {
    console.log('До начала периода (17.12.2026 03:00 МСК) — ничего не делаем.');
    return;
  }
  for (const t of report.targets) {
    console.log(`${t.orgName} (отдел Sigur ${t.sigurDepartmentId}): в Sigur ${t.sigurCount}, в employees ${t.dbCount}`
      + `, только в БД ${t.onlyInDb.length}${t.onlyInDb.length ? ` [${t.onlyInDb.slice(0, 20).join(', ')}]` : ''}`
      + `, только в Sigur ${t.onlyInSigur.length}${t.onlyInSigur.length ? ` [${t.onlyInSigur.slice(0, 20).join(', ')}]` : ''}`
      + `${t.otherDepartment ? `, из другого отдела в ответе ${t.otherDepartment}` : ''}`);
  }

  const groups = new Map<string, IOrgBlockItem[]>();
  for (const item of report.items) {
    const key = `${item.orgName} :: ${item.decision}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const quiet = new Set(['skip:blocked_before', 'skip:ours', 'done:unblocked', 'done:never_blocked']);
  for (const [key, items] of [...groups.entries()].sort()) {
    const [org, decision] = key.split(' :: ');
    console.log(`--- ${org}: ${label(decision)} — ${items.length}`);
    if (report.dryRun || !quiet.has(decision)) items.forEach(item => console.log(itemLine(item)));
  }

  if (!report.dryRun) {
    const outcomes = new Map<string, number>();
    report.items.filter(i => i.outcome).forEach(i => outcomes.set(i.outcome as string, (outcomes.get(i.outcome as string) ?? 0) + 1));
    console.log(`Итог записи: ${[...outcomes.entries()].map(([k, v]) => `${k} ${v}`).join(', ') || 'записей не было'}`);
  }
  if (report.phase === 'unblock') {
    for (const snapshot of report.snapshots) {
      console.log(`--- ${snapshot.orgName}: заблокированы до периода (снимок первого прогона) — ${snapshot.profiles.length}`);
      snapshot.profiles.forEach(p => console.log(`  ${p.pass_number ? `№ ${p.pass_number}` : 'без №'} | ${p.name} | sigur ${p.sigur_id} | ${label(`skip:${p.reason}`)}`));
    }
  }
  if (report.stoppedOnFailures) console.log('ВНИМАНИЕ: 20 ошибок подряд, прогон остановлен.');
  if (report.aborted) console.log('ВНИМАНИЕ: потерян lease, прогон остановлен.');
  if (report.closedNow) console.log('Сверка закрыта: всё снято или оставлено с причиной. Строку cron можно убрать.');
};

async function withLease<T>(work: (isLost: () => boolean) => Promise<T>): Promise<T | null> {
  const owner = getSigurRuntimeOwner('contractor-org-block-period-cli');
  const lease = await tryAcquireSigurRuntimeLease({ key: LEASE_KEY, owner, ttlSeconds: LEASE_TTL_SECONDS });
  if (!lease.acquired) return null;
  let lost = false;
  const stopHeartbeat = startSigurRuntimeLeaseHeartbeat({
    key: LEASE_KEY,
    owner,
    ttlSeconds: LEASE_TTL_SECONDS,
    onLost: () => { lost = true; },
    onError: () => { lost = true; },
  });
  try {
    return await work(() => lost);
  } finally {
    stopHeartbeat();
    await releaseSigurRuntimeLease({ key: LEASE_KEY, owner });
  }
}

async function main(): Promise<number> {
  const apply = hasFlag('apply');
  const phaseArg = flagValue('phase');
  let phase: OrgBlockPhase | undefined;
  if (hasFlag('phase')) {
    if (phaseArg !== 'block' && phaseArg !== 'unblock') throw new Error('--phase принимает block или unblock');
    phase = phaseArg;
  }
  if (apply && phase && !(phase === 'unblock' && hasFlag('emergency'))) {
    throw new Error('С --apply фазу выбирает время. Досрочное снятие: --apply --phase unblock --emergency');
  }

  const report = apply
    ? await withLease(isLost => runOrgBlockPeriod({ apply: true, phase, shouldAbort: isLost }))
    : await runOrgBlockPeriod({ apply: false, phase });
  if (!report) {
    console.log(`[org-block] ${new Date().toISOString()} предыдущий прогон ещё идёт (lease занят) — пропуск`);
    return 0;
  }
  printReport(report);
  const problems = report.items.filter(isProblem).length;
  return problems > 0 || report.stoppedOnFailures || report.aborted ? 1 : 0;
}

main()
  .then(async code => {
    await closeDb().catch(() => undefined);
    process.exit(code);
  })
  .catch(async error => {
    console.error('[org-block] fatal:', error instanceof Error ? error.message : error);
    await closeDb().catch(() => undefined);
    process.exit(2);
  });
