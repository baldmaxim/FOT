/**
 * «Копировать» доплату или удержание (этап 4): то же широкое окно «на нескольких», заполненное строкой — её сотрудник
 * уже выбран (своя сумма пустая — берёт «Сумму всем», равную сумме строки: добавленным та же), общие поля, комментарий
 * и файлы исходного (✕ — не переносить). Сохраняется новым документом с новым operation_id по правилам добавления.
 */
import type { IDocumentCopyFields } from '../services/payrollBatchRequest';
import type { IBatchCandidate, IBatchPick } from './employeeBatch';

/** Строка, которую копируют: сотрудник (id документа — для переноса файлов, documentCopyFields). */
export interface ICopySourceRow {
  employee_id: number;
  full_name: string | null;
  department?: string | null;
  position?: string | null;
}

/** Сотрудник строки как подсказка поиска окна: поля, которых у строки нет, окно дополняет своими (extra). */
export interface ICopyCandidate extends IBatchCandidate {
  department: string | null;
  position: string | null;
}

/**
 * Сотрудник исходной строки — выбран в окне копии (права и правила месяца проверит сервер — причина ляжет в его
 * строку); у окна без копии — никого. extra — поля подсказки своего окна (право правки и т.п.).
 */
export const copyInitialPicks = <E extends object>(
  source: ICopySourceRow | undefined,
  extra: E,
): IBatchPick<ICopyCandidate & E>[] => (
  source ? [{
    candidate: {
      id: source.employee_id,
      full_name: source.full_name,
      department: source.department ?? null,
      position: source.position ?? null,
      ...extra,
    },
    amount: '',
  }] : []
);

/** Переносимые файлы исходного: id документа и оставленные файлы. Нечего переносить — пусто (обычное добавление). */
export const documentCopyFields = (
  sourceId: number | null,
  keptFiles: ReadonlyArray<{ id: number }>,
): IDocumentCopyFields => (
  sourceId !== null && keptFiles.length > 0
    ? { copy_from_id: sourceId, copy_file_ids: keptFiles.map(file => file.id) }
    : {}
);

/** Месяц исходного мог уйти за пределы списка окна — оставляем его выбранным (сервер ответит по правилам месяца). */
export const withKeptMonth = (options: readonly string[], kept: string | null | undefined): string[] => (
  kept && !options.includes(kept) ? [...options, kept] : [...options]
);
