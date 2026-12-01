/**
 * Дубли «Файлов дня» табеля (окно дня → «Файлы»).
 *
 * До фикса список файлов дня 30 с брался из HTTP-кэша браузера: загруженный файл не
 * появлялся, и его прикладывали к тому же дню ещё раз (на проде 01.12.2026 — 64 лишних
 * копии у 40 пар «день + файл»). Скрипт оставляет у каждого дня по одной копии файла.
 *
 * Дубль = тот же день сотрудника и то же СОДЕРЖИМОЕ (sha256 файла из R2), а не только имя:
 * одинаковое имя и размер с другим содержимым остаются оба. Оставляется самая ранняя
 * загрузка, остальные удаляются как кнопкой 🗑: документ и ссылка в транзакции
 * (deleteDayFile — только файл дня без чужих ссылок), затем объект R2, запись в аудит.
 * Всем оставшимся файлам дня без sha256 он дописывается — повторная загрузка того же
 * файла дальше узнаётся по содержимому.
 *
 * Повторный запуск ничего не меняет. Файл, который не скачался из R2, не трогается.
 *
 * Запуск (на сервере, из fot-server):
 *   npx tsx scripts/dedup-timesheet-day-files.ts            # отчёт, без записи
 *   npx tsx scripts/dedup-timesheet-day-files.ts --apply    # удалить дубли
 */
import { createHash } from 'node:crypto';
import { execute, query } from '../src/config/postgres.js';
import { r2Service } from '../src/services/r2.service.js';
import { auditService, AUDIT_ACTIONS } from '../src/services/audit.service.js';
import {
  DAY_FILE_ENTITY_TYPE,
  DAY_FILE_PURPOSE,
  deleteDayFile,
} from '../src/services/timesheet-day-files.service.js';

const APPLY = process.argv.includes('--apply');

interface IDayFileRow {
  id: string;
  entity_id: string;
  file_name: string;
  file_size: number;
  r2_key: string;
  sha256: string | null;
  created_at: Date;
  employee_name: string | null;
}

interface IDayFile {
  id: number;
  entityId: string;
  fileName: string;
  fileSize: number;
  r2Key: string;
  storedSha: string | null;
  sha: string | null;
  createdAt: Date;
  employeeName: string;
}

const downloadSha = async (r2Key: string): Promise<string> => {
  const url = await r2Service.generateDownloadUrl(r2Key);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`R2 ${response.status}`);
  return createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
};

const label = (file: IDayFile): string => {
  const [, workDate] = file.entityId.split('|');
  return `${file.employeeName} ${workDate} «${file.fileName}»`;
};

async function loadDayFiles(): Promise<IDayFile[]> {
  const rows = await query<IDayFileRow>(
    `SELECT d.id::text AS id, dl.entity_id, d.file_name, d.file_size, d.r2_key, d.sha256, d.created_at,
            e.full_name AS employee_name
       FROM document_links dl
       JOIN documents d ON d.id = dl.document_id
       LEFT JOIN employees e ON e.id::text = split_part(dl.entity_id, '|', 1)
      WHERE dl.entity_type = $1 AND dl.purpose = $2 AND d.deleted_at IS NULL
      ORDER BY dl.entity_id, d.created_at, d.id`,
    [DAY_FILE_ENTITY_TYPE, DAY_FILE_PURPOSE],
  );
  return rows.map(row => ({
    id: Number(row.id),
    entityId: row.entity_id,
    fileName: row.file_name,
    fileSize: Number(row.file_size),
    r2Key: row.r2_key,
    storedSha: row.sha256 ? row.sha256.trim() : null,
    sha: row.sha256 ? row.sha256.trim() : null,
    createdAt: new Date(row.created_at),
    employeeName: row.employee_name ?? `сотрудник ${row.entity_id.split('|')[0]}`,
  }));
}

async function main(): Promise<void> {
  if (!(await r2Service.isEnabledAsync())) throw new Error('R2 не настроен');

  const files = await loadDayFiles();
  console.log(`Файлов дня: ${files.length}`);

  let unreadable = 0;
  for (const file of files) {
    if (file.sha) continue;
    try {
      file.sha = await downloadSha(file.r2Key);
    } catch (err) {
      unreadable++;
      console.warn(`⚠️  не скачался, не трогаю: doc ${file.id} ${label(file)} — ${(err as Error).message}`);
    }
  }

  // Дубли: тот же день и то же содержимое. Самая ранняя загрузка остаётся.
  const groups = new Map<string, IDayFile[]>();
  for (const file of files) {
    if (!file.sha) continue;
    const key = `${file.entityId}|${file.sha}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }

  const toDelete: Array<{ file: IDayFile; kept: IDayFile }> = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [kept, ...dups] = [...group].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
    console.log(`• ${label(kept)}: оставить doc ${kept.id}, удалить ${dups.map(d => d.id).join(', ')}`);
    for (const dup of dups) toDelete.push({ file: dup, kept });
  }

  // Одинаковые имя и размер, но разное содержимое — не дубль, только для сведения.
  const byName = new Map<string, IDayFile[]>();
  for (const file of files) {
    const key = `${file.entityId}|${file.fileName}|${file.fileSize}`;
    byName.set(key, [...(byName.get(key) ?? []), file]);
  }
  for (const group of byName.values()) {
    const shas = new Set(group.map(f => f.sha).filter(Boolean));
    if (shas.size > 1) console.log(`ℹ️  разное содержимое при том же имени и размере, оставляю все: ${label(group[0])}`);
  }

  const deleteIds = new Set(toDelete.map(item => item.file.id));
  const shaToStore = files.filter(f => f.sha && !f.storedSha && !deleteIds.has(f.id));

  console.log(
    `\nГрупп с дублями: ${new Set(toDelete.map(item => item.kept.id)).size}; копий ${APPLY ? 'удаляю' : 'к удалению'}: ${toDelete.length}; `
    + `sha256 дописать: ${shaToStore.length}; не скачались: ${unreadable}`,
  );
  if (!APPLY) {
    console.log('Это отчёт. Для удаления дублей — флаг --apply');
    return;
  }

  let deleted = 0;
  for (const { file, kept } of toDelete) {
    const result = await deleteDayFile(file.id);
    if (!result.deleted) {
      console.warn(`⚠️  doc ${file.id} не удалён (не только файл дня) — ${label(file)}`);
      continue;
    }
    deleted++;
    if (result.r2Key) {
      try {
        await r2Service.deleteObject(result.r2Key);
      } catch (err) {
        console.warn(`⚠️  R2 ${result.r2Key} не удалён: ${(err as Error).message}`);
      }
    }
    await auditService.log({
      user_id: null,
      action: AUDIT_ACTIONS.TIMESHEET_DAY_FILE_DELETED,
      entity_type: DAY_FILE_ENTITY_TYPE,
      entity_id: file.entityId,
      details: { document_id: file.id, file_name: result.fileName, reason: 'duplicate', kept_document_id: kept.id },
    });
  }

  let stored = 0;
  for (const file of shaToStore) {
    stored += await execute(
      'UPDATE documents SET sha256 = $2 WHERE id = $1 AND sha256 IS NULL AND deleted_at IS NULL',
      [file.id, file.sha],
    );
  }

  console.log(`Готово: удалено копий ${deleted} из ${toDelete.length}; sha256 дописан у ${stored}`);
}

main()
  .catch(err => { console.error('❌ Ошибка:', err); process.exit(1); })
  .then(() => process.exit(0));
