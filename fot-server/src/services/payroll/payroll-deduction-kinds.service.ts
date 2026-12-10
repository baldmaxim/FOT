/**
 * Справочник видов удержаний (миграция 299) — общий для «Зарплаты» («Справочник» → «Удержания») и кадров
 * («Управление кадрами» → «Удержания» → «Виды удержаний», миграция 318: у вида там ещё сумма по умолчанию).
 * Подвиды видов и дерево «вид → подвиды» — payroll-deduction-subkinds.service.ts (миграция 321).
 *
 * Вид, назначенный удержанию (staff_deductions), не удалить — FK RESTRICT.
 */
import { queryOne } from '../../config/postgres.js';
import { hasPgCode, isPgReferencedRow, PG_UNIQUE_VIOLATION } from './payroll-pg-errors.js';

export interface IPayrollDeductionKind {
  id: number;
  name: string;
}

/** Новый вид — в конец списка, после стартовых. */
const NEW_KIND_SORT_ORDER = 1000;

/**
 * Вида нет — null; есть, но делится по дням участка (миграция 404, признак split_by_site_days) — 'locked': статья 1С
 * meals в «Своде» привязана к его названию, переименование разорвало бы её.
 */
const missingOrLocked = async (id: number): Promise<'locked' | null> => (
  (await queryOne<{ locked: boolean }>(
    'SELECT split_by_site_days AS locked FROM payroll_deduction_kinds WHERE id = $1',
    [id],
  ))?.locked ? 'locked' : null
);

/** Добавить вид. Такой уже есть (без учёта регистра и пробелов по краям) — null. */
export const addDeductionKind = async (name: string): Promise<IPayrollDeductionKind | null> => {
  try {
    return await queryOne<IPayrollDeductionKind>(
      `INSERT INTO payroll_deduction_kinds (name, sort_order) VALUES ($1, $2) RETURNING id, name`,
      [name, NEW_KIND_SORT_ORDER],
    );
  } catch (err) {
    if (hasPgCode(err, PG_UNIQUE_VIOLATION)) return null;
    throw err;
  }
};

/**
 * Переименовать вид. Вида нет — null; название занято другим видом — 'duplicate'; вид делится по дням участка —
 * 'locked'. Прежнее название возвращается для аудита («было → стало»).
 */
export const renameDeductionKind = async (
  id: number,
  name: string,
): Promise<{ kind: IPayrollDeductionKind; previousName: string } | 'duplicate' | 'locked' | null> => {
  try {
    const row = await queryOne<IPayrollDeductionKind & { previous_name: string }>(
      `UPDATE payroll_deduction_kinds k
          SET name = $2
         FROM (SELECT id, name, split_by_site_days FROM payroll_deduction_kinds WHERE id = $1 FOR UPDATE) prev
        WHERE k.id = prev.id AND (NOT prev.split_by_site_days OR prev.name = $2)
        RETURNING k.id, k.name, prev.name AS previous_name`,
      [id, name],
    );
    return row ? { kind: { id: row.id, name: row.name }, previousName: row.previous_name } : missingOrLocked(id);
  } catch (err) {
    if (hasPgCode(err, PG_UNIQUE_VIOLATION)) return 'duplicate';
    throw err;
  }
};

/** Вид со суммой по умолчанию — справочник во вкладке кадров «Удержания» (миграция 318). */
export interface IDeductionKindWithDefault extends IPayrollDeductionKind {
  /** NUMERIC как строка: «5000.00»; не задана — null. */
  default_amount: string | null;
  /** У удержания вида обязательны место и дата нарушения (миграция 383); только SQL. */
  requires_place_date: boolean;
}

const KIND_WITH_DEFAULT_COLUMNS = `id, name, default_amount::text AS default_amount, requires_place_date`;

/** Добавить вид с суммой по умолчанию. Такой уже есть — null. */
export const addDeductionKindWithDefault = async (
  name: string,
  defaultAmount: number | null,
): Promise<IDeductionKindWithDefault | null> => {
  try {
    return await queryOne<IDeductionKindWithDefault>(
      `INSERT INTO payroll_deduction_kinds (name, sort_order, default_amount) VALUES ($1, $2, $3)
       RETURNING ${KIND_WITH_DEFAULT_COLUMNS}`,
      [name, NEW_KIND_SORT_ORDER, defaultAmount],
    );
  } catch (err) {
    if (hasPgCode(err, PG_UNIQUE_VIOLATION)) return null;
    throw err;
  }
};

/**
 * Название и сумма по умолчанию вида. Вида нет — null; название занято другим видом — 'duplicate'; переименовать вид,
 * который делится по дням участка, — 'locked' (сумму по умолчанию менять можно). Прежние значения возвращаются для
 * аудита («было → стало»).
 */
export const updateDeductionKind = async (
  id: number,
  name: string,
  defaultAmount: number | null,
): Promise<{ before: IDeductionKindWithDefault; after: IDeductionKindWithDefault } | 'duplicate' | 'locked' | null> => {
  try {
    const row = await queryOne<IDeductionKindWithDefault & { previous_name: string; previous_amount: string | null }>(
      `UPDATE payroll_deduction_kinds k
          SET name = $2, default_amount = $3
         FROM (SELECT id, name, default_amount, split_by_site_days FROM payroll_deduction_kinds WHERE id = $1 FOR UPDATE) prev
        WHERE k.id = prev.id AND (NOT prev.split_by_site_days OR prev.name = $2)
        RETURNING k.id, k.name, k.default_amount::text AS default_amount, k.requires_place_date,
                  prev.name AS previous_name, prev.default_amount::text AS previous_amount`,
      [id, name, defaultAmount],
    );
    if (!row) return missingOrLocked(id);
    return {
      before: {
        id: row.id, name: row.previous_name, default_amount: row.previous_amount, requires_place_date: row.requires_place_date,
      },
      after: { id: row.id, name: row.name, default_amount: row.default_amount, requires_place_date: row.requires_place_date },
    };
  } catch (err) {
    if (hasPgCode(err, PG_UNIQUE_VIOLATION)) return 'duplicate';
    throw err;
  }
};

/**
 * Удалить вид (его подвиды уходят с ним). Вида нет — null; назначен удержаниям — { inUse: сколько сотрудников }
 * (FK RESTRICT: отдельной проверки перед удалением нет, гонку решает сама БД).
 */
export const deleteDeductionKind = async (
  id: number,
): Promise<IPayrollDeductionKind | { inUse: number } | null> => {
  try {
    return await queryOne<IPayrollDeductionKind>(
      `DELETE FROM payroll_deduction_kinds WHERE id = $1 RETURNING id, name`,
      [id],
    );
  } catch (err) {
    if (!isPgReferencedRow(err)) throw err;
    const used = await queryOne<{ total: number }>(
      // Помесячные и плановые (миграция 357): человек с обоими — один.
      `SELECT count(DISTINCT employee_id)::int AS total
         FROM (SELECT employee_id FROM staff_deductions WHERE kind_id = $1
               UNION ALL
               SELECT employee_id FROM payroll_planned_deductions WHERE kind_id = $1) used`,
      [id],
    );
    return { inUse: used?.total ?? 0 };
  }
};
