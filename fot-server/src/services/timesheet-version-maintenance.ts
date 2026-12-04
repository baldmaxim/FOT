// Пересборка версий закрытых табелей, когда их содержимое изменилось не через
// «Открыть → правки → Закрыть».
//
// Правки дней закрытого табеля сюда не идут: новая официальная редакция для 1С создаётся при
// согласовании и при закрытии, закрытый табель правится только через «Открыть → правки → Закрыть».
// Функция не для пути записи дней — иначе вернулся бы обход замка для админа (поэтому она и
// вынесена из timesheet-version.service.ts, от гарда закрытого периода).
//
// Подачу помечают, когда пересчитались входные данные, а не дни:
//   • ручной SQL на проде или миграционный скрипт — помечает оператор;
//   • смена типа зоны точки доступа (миграция 305) — access-point-zone-reconcile.service.ts,
//     после пересчёта сводки и «Дороги», иначе обновлённые часы не дошли бы до 1С;
//   • смена графика задним числом: назначение сотрудника или объекта, шаблон, производственный календарь
//     (решение пользователя 04.12.2026) — schedule-change-reconcile.ts, тем же клиентом, что
//     и смена.
// Фоновый воркер (timesheet-version-rebuild.service.ts) пересобирает снимок и создаёт редакцию
// с source='rebuild' — только если содержимое действительно изменилось; основа расчёта
// зарплаты получает новую revision только при другом хэше.

import type { DbExecutor } from '../config/postgres.js';

/**
 * Помечает версии подач на аварийную пересборку.
 *
 * seq инкрементится, а не просто обновляется время: два изменения могут получить
 * одинаковый timestamp, и правка, пришедшая во время сборки, потерялась бы. Воркер
 * снимает метку только при совпадении seq.
 *
 * Счётчик неудач сбрасывается: новое вмешательство могло устранить причину прошлой
 * ошибки, и держать подачу под backoff'ом больше незачем.
 *
 * Помечаются только закрытые утверждённые подачи: открытую пересобирать нечего —
 * её редакция появится штатно при закрытии.
 */
export async function markVersionDirtyForOperatorRebuild(
  exec: DbExecutor,
  approvalIds: readonly number[],
  options: { delaySeconds?: number; onlyClean?: boolean } = {},
): Promise<number[]> {
  const ids = [...new Set(approvalIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (ids.length === 0) return [];
  // Пауза: воркер возьмёт подачу не раньше (version_rebuild_after) — повторная пометка её продлевает.
  const delaySeconds = Math.max(0, Math.round(options.delaySeconds ?? 0));

  // Строки блокируются по порядку id: две смены, помечающие пересекающиеся подачи, не встанут в deadlock.
  const result = await exec.query<{ id: number }>(
    `WITH target AS (
       SELECT id FROM timesheet_approvals
        WHERE id = ANY($1::bigint[])
          AND status = 'approved'
          AND unlocked_at IS NULL
          ${options.onlyClean ? 'AND version_dirty_at IS NULL' : ''}
        ORDER BY id
          FOR UPDATE
     )
     UPDATE timesheet_approvals a
        SET version_dirty_seq          = a.version_dirty_seq + 1,
            version_dirty_at           = clock_timestamp(),
            version_rebuild_attempts   = 0,
            version_rebuild_after      = CASE WHEN $2::int > 0
                                              THEN clock_timestamp() + make_interval(secs => $2::int)
                                              ELSE NULL END,
            version_rebuild_last_error = NULL
       FROM target
      WHERE a.id = target.id
      RETURNING a.id`,
    [ids, delaySeconds],
  );
  return result.rows.map(row => Number(row.id)).sort((a, b) => a - b);
}
