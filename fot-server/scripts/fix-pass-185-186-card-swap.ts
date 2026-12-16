/**
 * Разовая правка: СУ-61, пропуска 185 ↔ 186 — обмен картами (чипами) в Sigur и в БД.
 *
 * Причина (16.12.2026, Бадалов Рамз, пропуск 186): в пластике «186» чип 035,05434 (карта 41151,
 * value 23153A), который при заведении пула 23.05 записан на номер 185 (профиль 143784). На номер 186
 * (профиль 143785) записан чип 038,43435 (карта 41154, value 26A9AB). Турникет видит «Пропуск 185»
 * (профиль заблокирован) → «Нет допуска».
 *
 * Делает: 41151 → 143785 (Бадалов, срок прежней привязки 41154), 41154 → 143784 (свободный
 * заблокированный слот 185, срок прежней привязки 41151), card_uid 185/186 обменивает, пишет аудит.
 * Проверки перед записью — строгие: любое отличие от ожидаемого состояния → стоп, ничего не пишем.
 * Сбой Sigur посреди обмена → возврат исходных привязок.
 *
 * Запуск на сервере (рабочий .env сайта, запись в прод-БД и Sigur):
 *   cd /srv/sites/fot.su10.ru/fot-server && NODE_ENV=production \
 *     /opt/fot-build/fot-server/node_modules/.bin/tsx /opt/fot-build/fot-server/scripts/fix-pass-185-186-card-swap.ts [--apply]
 * Без --apply — DRY-RUN (только чтение).
 */
const APPLY = process.argv.includes('--apply');

const ORG_NAME = 'СУ-61 ООО';
const FORMAT = 'W26';
const SLOT = {
  pass: '185', employeeId: 143784, cardId: 41151, cardValue: '23153A', cardUid: '1823153A00000000',
} as const;
const HOLDER = {
  pass: '186', employeeId: 143785, cardId: 41154, cardValue: '26A9AB', cardUid: '1826A9AB00000000',
  holderName: 'Бадалов Рамз Эсонмурод Угли',
} as const;

interface IPassRow {
  id: string;
  pass_number: string;
  status: string;
  is_active: boolean;
  holder_name: string | null;
  sigur_employee_id: string | null;
  card_uid: string | null;
}

interface IBinding {
  employeeId: number;
  cardId: number;
  startDate: string;
  expirationDate: string;
}

/** Sigur хранит дату привязки «как прислали» без пояса; бэк на проде (UTC) шлёт ISO с Z — повторяем. */
const toSigurIso = (sigurDate: string): string => {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(sigurDate);
  if (!m) throw new Error(`нераспознанная дата привязки Sigur: ${sigurDate}`);
  return `${m[1]}T${m[2]}.000Z`;
};

async function main() {
  console.log(`=== Обмен картами 185 ↔ 186 (${ORG_NAME}) — ${APPLY ? 'ЗАПИСЬ' : 'DRY-RUN, ничего не пишем'} ===\n`);

  const { sigurService } = await import('../src/services/sigur.service.js');
  const { query, withTransaction } = await import('../src/config/postgres.js');
  const connection = await sigurService.getBackgroundConnectionType();

  const problems: string[] = [];
  const check = (ok: boolean, label: string) => {
    console.log(`  ${ok ? 'ок ' : 'НЕТ'}  ${label}`);
    if (!ok) problems.push(label);
  };

  // ---------- БД ----------
  console.log('БД:');
  const rows = await query<IPassRow>(
    `SELECT cp.id, cp.pass_number, cp.status, cp.is_active, cp.holder_name,
            cp.sigur_employee_id::text AS sigur_employee_id, cp.card_uid
       FROM contractor_passes cp
       JOIN org_departments d ON d.id = cp.org_department_id
      WHERE d.name = $1 AND cp.pass_number = ANY($2::text[])`,
    [ORG_NAME, [SLOT.pass, HOLDER.pass]],
  );
  const slotRow = rows.find(r => r.pass_number === SLOT.pass);
  const holderRow = rows.find(r => r.pass_number === HOLDER.pass);
  check(rows.length === 2 && !!slotRow && !!holderRow, 'в БД ровно по одной строке 185 и 186 у СУ-61');
  if (slotRow) {
    check(slotRow.status === 'assigned' && !slotRow.is_active && !slotRow.holder_name,
      `185 свободен (status=${slotRow.status}, active=${slotRow.is_active}, holder=${slotRow.holder_name ?? '—'})`);
    check(Number(slotRow.sigur_employee_id) === SLOT.employeeId, `185 → профиль ${SLOT.employeeId}`);
    check(slotRow.card_uid === SLOT.cardUid, `185 card_uid = ${SLOT.cardUid} (сейчас ${slotRow.card_uid})`);
  }
  if (holderRow) {
    check(holderRow.status === 'applied' && holderRow.is_active && holderRow.holder_name === HOLDER.holderName,
      `186 выдан ${HOLDER.holderName} (status=${holderRow.status}, active=${holderRow.is_active})`);
    check(Number(holderRow.sigur_employee_id) === HOLDER.employeeId, `186 → профиль ${HOLDER.employeeId}`);
    check(holderRow.card_uid === HOLDER.cardUid, `186 card_uid = ${HOLDER.cardUid} (сейчас ${holderRow.card_uid})`);
  }

  // ---------- Sigur ----------
  console.log('\nSigur:');
  const bindingsOfCard = async (cardId: number) =>
    (await sigurService.getCardBindings({ cardId }, connection)) as unknown as IBinding[];
  const bindingsOfEmployee = async (employeeId: number) =>
    (await sigurService.getCardBindings({ employeeId }, connection)) as unknown as IBinding[];

  const slotCardBinds = await bindingsOfCard(SLOT.cardId);
  const holderCardBinds = await bindingsOfCard(HOLDER.cardId);
  const slotEmpBinds = await bindingsOfEmployee(SLOT.employeeId);
  const holderEmpBinds = await bindingsOfEmployee(HOLDER.employeeId);
  check(slotCardBinds.length === 1 && slotCardBinds[0].employeeId === SLOT.employeeId,
    `карта ${SLOT.cardId} привязана только к ${SLOT.employeeId}`);
  check(holderCardBinds.length === 1 && holderCardBinds[0].employeeId === HOLDER.employeeId,
    `карта ${HOLDER.cardId} привязана только к ${HOLDER.employeeId}`);
  check(slotEmpBinds.length === 1 && slotEmpBinds[0].cardId === SLOT.cardId,
    `у профиля ${SLOT.employeeId} одна карта ${SLOT.cardId}`);
  check(holderEmpBinds.length === 1 && holderEmpBinds[0].cardId === HOLDER.cardId,
    `у профиля ${HOLDER.employeeId} одна карта ${HOLDER.cardId}`);

  const cards = (await sigurService.getCards({ value: SLOT.cardValue }, connection)) as Record<string, unknown>[];
  const cards2 = (await sigurService.getCards({ value: HOLDER.cardValue }, connection)) as Record<string, unknown>[];
  check(cards.some(c => Number(c.id) === SLOT.cardId && c.value === SLOT.cardValue),
    `карта ${SLOT.cardId} = value ${SLOT.cardValue}`);
  check(cards2.some(c => Number(c.id) === HOLDER.cardId && c.value === HOLDER.cardValue),
    `карта ${HOLDER.cardId} = value ${HOLDER.cardValue}`);

  const slotEmp = (await sigurService.getEmployeeById(SLOT.employeeId, connection)) as Record<string, unknown>;
  const holderEmp = (await sigurService.getEmployeeById(HOLDER.employeeId, connection)) as Record<string, unknown>;
  check(slotEmp.isBlocked === true, `профиль ${SLOT.employeeId} «${String(slotEmp.name)}» заблокирован`);
  check(holderEmp.isBlocked === false && holderEmp.name === HOLDER.holderName,
    `профиль ${HOLDER.employeeId} «${String(holderEmp.name)}» активен`);

  if (problems.length > 0) {
    console.log(`\nСТОП: ${problems.length} несоответствий, ничего не пишем.`);
    process.exitCode = 1;
    return;
  }

  const slotOld = slotCardBinds[0];
  const holderOld = holderCardBinds[0];
  const holderExp = toSigurIso(holderOld.expirationDate);
  const slotExp = toSigurIso(slotOld.expirationDate);

  console.log('\nПлан:');
  console.log(`  1. снять ${HOLDER.employeeId}↔${HOLDER.cardId} и ${SLOT.employeeId}↔${SLOT.cardId}`);
  console.log(`  2. ${HOLDER.employeeId} (${HOLDER.holderName}) ← карта ${SLOT.cardId} (035,05434), до ${holderOld.expirationDate}`);
  console.log(`  3. ${SLOT.employeeId} (Пропуск 185) ← карта ${HOLDER.cardId} (038,43435), до ${slotOld.expirationDate}`);
  console.log(`  4. БД: card_uid 185 ↔ 186 + audit_logs`);

  if (!APPLY) {
    console.log('\nDRY-RUN. Для записи: npx tsx scripts/fix-pass-185-186-card-swap.ts --apply');
    return;
  }

  // ---------- Запись в Sigur с возвратом при сбое ----------
  const done: string[] = [];
  const restore = async () => {
    console.log('  ↺ возврат исходных привязок…');
    const restoreStep = async (label: string, fn: () => Promise<void>) => {
      try { await fn(); console.log(`    ✓ ${label}`); } catch (e) {
        console.log(`    ✗ ${label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    if (done.includes('slot-new')) {
      await restoreStep(`снять ${SLOT.employeeId}↔${HOLDER.cardId}`,
        () => sigurService.deleteEmployeeCardBinding(SLOT.employeeId, HOLDER.cardId, FORMAT, connection));
    }
    if (done.includes('holder-new')) {
      await restoreStep(`снять ${HOLDER.employeeId}↔${SLOT.cardId}`,
        () => sigurService.deleteEmployeeCardBinding(HOLDER.employeeId, SLOT.cardId, FORMAT, connection));
    }
    if (done.includes('holder-del')) {
      await restoreStep(`вернуть ${HOLDER.employeeId}↔${HOLDER.cardId}`,
        () => sigurService.createEmployeeCardBinding(HOLDER.employeeId, HOLDER.cardId,
          toSigurIso(holderOld.startDate), holderExp, connection, FORMAT));
    }
    if (done.includes('slot-del')) {
      await restoreStep(`вернуть ${SLOT.employeeId}↔${SLOT.cardId}`,
        () => sigurService.createEmployeeCardBinding(SLOT.employeeId, SLOT.cardId,
          toSigurIso(slotOld.startDate), slotExp, connection, FORMAT));
    }
  };

  console.log('\nЗапись:');
  const nowIso = new Date().toISOString();
  try {
    await sigurService.deleteEmployeeCardBinding(HOLDER.employeeId, HOLDER.cardId, FORMAT, connection);
    done.push('holder-del'); console.log(`  ✓ снято ${HOLDER.employeeId}↔${HOLDER.cardId}`);
    await sigurService.deleteEmployeeCardBinding(SLOT.employeeId, SLOT.cardId, FORMAT, connection);
    done.push('slot-del'); console.log(`  ✓ снято ${SLOT.employeeId}↔${SLOT.cardId}`);
    await sigurService.createEmployeeCardBinding(HOLDER.employeeId, SLOT.cardId, nowIso, holderExp, connection, FORMAT);
    done.push('holder-new'); console.log(`  ✓ ${HOLDER.employeeId} ← ${SLOT.cardId}`);
    await sigurService.createEmployeeCardBinding(SLOT.employeeId, HOLDER.cardId, nowIso, slotExp, connection, FORMAT);
    done.push('slot-new'); console.log(`  ✓ ${SLOT.employeeId} ← ${HOLDER.cardId}`);
  } catch (e) {
    console.log(`  ✗ ОШИБКА Sigur: ${e instanceof Error ? e.message : String(e)}`);
    await restore();
    process.exitCode = 1;
    return;
  }
  sigurService.invalidateCardListCache();

  try {
    await withTransaction(async client => {
      const upd = await client.query(
        `UPDATE contractor_passes
            SET card_uid = CASE id WHEN $1::uuid THEN $3 WHEN $2::uuid THEN $4 END,
                updated_at = now()
          WHERE id IN ($1::uuid, $2::uuid)
            AND card_uid = CASE id WHEN $1::uuid THEN $4 WHEN $2::uuid THEN $3 END`,
        [holderRow!.id, slotRow!.id, SLOT.cardUid, HOLDER.cardUid],
      );
      if (upd.rowCount !== 2) throw new Error(`обновлено строк ${upd.rowCount}, ожидалось 2`);
      await client.query(
        `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
         VALUES (NULL, 'CONTRACTOR_PASS_CARD_SWAP', 'contractor_pass', $1, $2::jsonb)`,
        [holderRow!.id, JSON.stringify({
          reason: 'в пластике «186» чип номера 185 (заведение пула 23.05); Бадалов получал «Нет допуска»',
          org: ORG_NAME,
          script: 'scripts/fix-pass-185-186-card-swap.ts',
          pass_186: { id: holderRow!.id, sigur_employee_id: HOLDER.employeeId,
            card_uid: { before: HOLDER.cardUid, after: SLOT.cardUid }, sigur_card: { before: HOLDER.cardId, after: SLOT.cardId } },
          pass_185: { id: slotRow!.id, sigur_employee_id: SLOT.employeeId,
            card_uid: { before: SLOT.cardUid, after: HOLDER.cardUid }, sigur_card: { before: SLOT.cardId, after: HOLDER.cardId } },
        })],
      );
    });
    console.log('  ✓ БД: card_uid обменяны, аудит записан');
  } catch (e) {
    console.log(`  ✗ ОШИБКА БД: ${e instanceof Error ? e.message : String(e)} — возвращаю Sigur`);
    await restore();
    process.exitCode = 1;
    return;
  }

  console.log('\nПроверка после записи:');
  const a = await bindingsOfEmployee(HOLDER.employeeId);
  const b = await bindingsOfEmployee(SLOT.employeeId);
  console.log(`  ${HOLDER.employeeId}: ${JSON.stringify(a)}`);
  console.log(`  ${SLOT.employeeId}: ${JSON.stringify(b)}`);
  const after = await query<IPassRow>(
    `SELECT cp.id, cp.pass_number, cp.status, cp.is_active, cp.holder_name,
            cp.sigur_employee_id::text AS sigur_employee_id, cp.card_uid
       FROM contractor_passes cp WHERE cp.id = ANY($1::uuid[]) ORDER BY cp.pass_number`,
    [[holderRow!.id, slotRow!.id]],
  );
  for (const r of after) console.log(`  БД ${r.pass_number}: card_uid ${r.card_uid}`);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(err => {
  console.error('Ошибка:', err?.stack ?? err?.message ?? err);
  process.exit(1);
});
