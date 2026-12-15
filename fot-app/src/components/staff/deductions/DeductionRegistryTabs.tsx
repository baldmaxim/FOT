import { useCallback, useEffect, useId, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Paperclip, Utensils } from 'lucide-react';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { useRegistryMonths } from '../../../hooks/useRegistryMonths';
import {
  DISTRIBUTION_KEY,
  type IDeductionDistributionApi,
  type IDistributionDocument,
} from '../../../services/deductionDistributionService';
import type { DocumentFileUrl } from '../../../services/documentFilesRequest';
import type {
  IDeductionFile,
  IPlannedDeduction,
  IPlannedDeductionApi,
  IStaffDeduction,
  IStaffDeductionKind,
} from '../../../services/staffDeductionService';
import {
  distributionCaption,
  distributionRemovalQuestion,
  isDistributionRow,
} from '../../../utils/deductionDistribution';
import { invalidateDeductionQueries } from '../../../utils/deductionQueries';
import { isDeletedDocument } from '../../../utils/deletedDocument';
import { formatMoney, formatMonthLabel } from '../../../utils/formatMoney';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { EMPLOYEE_ROW_GROUP } from '../../../utils/payrollRegistries';
import {
  buildDeductionMonthExport,
  buildDeductionMonthRows,
  buildPlannedDeductionExport,
  DEDUCTION_MONTH_COLUMNS,
  deductionDismissedTone,
  isDismissedDeductionRow,
  PLANNED_DEDUCTION_COLUMNS,
  plannedDeductionRemovalQuestion,
  type IDeductionMonthRow,
} from '../../../utils/plannedDeductionTable';
import { staffDeductionKindLabel } from '../../../utils/staffDeductionTable';
import type { ITableExportSnapshot } from '../../../utils/tableView';
import type { DocumentRestoreStatus, IDocumentRestoreBody } from '../../../utils/documentRestore';
import { FilePreviewModal } from '../../documents/FilePreviewModal';
import { SupplementFilesModal } from '../../salary/registry/SupplementFilesModal';
import fileStyles from '../../salary/registry/SupplementFiles.module.css';
import { useSupplementFileOpen } from '../../salary/registry/useSupplementFileOpen';
import { RegistryDeletedCell } from '../../ui/registry/RegistryDeletedCell';
import { RegistryPanel, type IRegistryToolbarAction } from '../../ui/registry/RegistryPanel';
import { deletedRowTone } from '../../ui/registry/registryDeletedTone';
import { RegistryTabs, type IRegistryTab } from '../../ui/registry/RegistryTabs';
import tabStyles from '../../ui/registry/RegistryTabs.module.css';
import { DeductionDistributionModal } from './DeductionDistributionModal';
import { PlannedDeductionBatchForm } from './PlannedDeductionBatchForm';
import { PlannedDeductionForm, type IPlannedDeductionEditorApi } from './PlannedDeductionForm';
import { StaffDeductionBatchForm } from './StaffDeductionBatchForm';
import { StaffDeductionModal, type IStaffDeductionEditorApi } from './StaffDeductionModal';
import { canRestoreMonthRow, useDeductionRestore } from './useDeductionRestore';

type DeductionTab = 'month' | 'planned';

const DEDUCTION_TABS: ReadonlyArray<IRegistryTab<DeductionTab>> = [
  { key: 'month', label: 'Удержания за месяц' },
  { key: 'planned', label: 'Плановые удержания' },
];

type ExportSender = (snapshot: ITableExportSnapshot) => Promise<{ blob: Blob; filename: string }>;

/** Чем раздел (кадры или «Зарплата») отличается: свои пути, права, ключи запросов и выгрузки; записи одни. */
export interface IDeductionRegistryApi<Staff extends IStaffDeduction> {
  /** Префиксы ключей запросов раздела: помесячные и плановые. */
  staffKey: readonly unknown[];
  plannedKey: readonly unknown[];
  /** Помесячные выбранных месяцев (months — значения YYYY-MM, param — ?months=). */
  listStaff: (months: { value: string[]; param: string }, signal: AbortSignal) => Promise<Staff[]>;
  /** Можно ли ✎ и 🗑 помесячной строки (в «Зарплате» — can_edit строки). */
  canEditStaff: (row: Staff) => boolean;
  removeStaff: (id: number) => Promise<void>;
  /** ↺ «Вернуть» удалённое (миграция 419). */
  restoreStaff: (id: number, body: IDocumentRestoreBody) => Promise<DocumentRestoreStatus>;
  staffEditor: IStaffDeductionEditorApi;
  planned: IPlannedDeductionApi;
  /** Поиск «Добавить сотрудника» планового — тот же, что у помесячного. */
  plannedEditor: IPlannedDeductionEditorApi;
  exportMonth: ExportSender;
  exportPlanned: ExportSender;
  /**
   * «Питание на участок» (миграция 404) — только у кадров: кнопка и документ участка. Нет («Зарплата») — строки участка
   * только для чтения.
   */
  distribution?: IDeductionDistributionApi;
  /**
   * Список раздела отдаёт и уволенных (кадры): в фильтре «ФИО» галочки «Уволенные» / «Только уволенные». В «Зарплате»
   * «штат» — только работающие, галочек нет.
   */
  listsDismissed?: boolean;
}

interface IDeductionRegistryTabsProps<Staff extends IStaffDeduction> {
  api: IDeductionRegistryApi<Staff>;
  /** Право правки раздела: «Добавить сотрудника», ✎ и 🗑. */
  canEdit: boolean;
  kinds: readonly IStaffDeductionKind[];
  /** Внутри окна «Справочника»: фильтры и формы поверх окна, таблица прокручивается внутри. */
  raised?: boolean;
  /** «Виды удержаний» у кадров — на обеих вкладках. */
  toolbarAction?: IRegistryToolbarAction;
  /** Открыто ли поверх что-то своё (фильтр, окно правки): окно «Справочника» тогда не закрывается по Escape. */
  onOverlayChange?: (open: boolean) => void;
}

type EditorState =
  /** source — «Копировать» (этап 4): окно добавления, заполненное этой строкой. */
  | { mode: 'add-staff'; source?: IStaffDeduction }
  | { mode: 'add-planned'; source?: IPlannedDeduction }
  | { mode: 'staff'; row: IStaffDeduction }
  | { mode: 'planned'; row: IPlannedDeduction }
  /** document — ✎ строки участка (пересчёт документа); нет — новый. */
  | { mode: 'distribution'; document?: IDistributionDocument }
  | null;

const rowName = (row: { full_name: string }): string => row.full_name;
const monthRowKey = (row: IDeductionMonthRow): string => row.key;
const plannedRowKey = (row: IPlannedDeduction): string => `planned:${row.id}`;
const canEditMonthRow = (row: IDeductionMonthRow): boolean => row.can_edit;
const canEditPlannedRow = (row: IPlannedDeduction): boolean => row.can_edit;
/** Удалённая строка — зачёркнута (важнее); иначе уволенный — подсвечен с «Уволен дд.мм.гггг». */
const deductionRowTone = (row: IDeductionMonthRow | IPlannedDeduction) => deletedRowTone(row) ?? deductionDismissedTone(row);
/** «Копировать» — у разового и планового, и у удалённых; строку участка (миграция 404) — нет: её создаёт документ. */
const canCopyMonthRow = (row: IDeductionMonthRow): boolean => (
  row.planned !== undefined || (row.staff !== undefined && !isDistributionRow(row.staff))
);

/** Файлы удержания строки (миграция 403): документ и путь ссылки — у разового и планового свои. */
interface IFilesTarget {
  fullName: string;
  docId: number;
  files: IDeductionFile[];
  getUrl: DocumentFileUrl;
}

type KindCellRow = IDeductionMonthRow | IPlannedDeduction;

/**
 * «Удержания» кадров и «Справочника» «Зарплаты» (миграции 321, 357) — вкладки одного окна, месяц общий, поиск и
 * фильтры у каждой свои. «Удержания за месяц» — помесячные и плановые выбранных месяцев (плановые сервер
 * разворачивает тем же SQL, что и расчёт), столбец «Тип»; «Добавить сотрудника» — помесячное нескольким сразу (миграция
 * 405, StaffDeductionBatchForm; плановое — PlannedDeductionBatchForm), ✎ — по одному. «Плановые удержания» —
 * периоды; «Убрать» идущее закрывает месяцем перед текущим (прошлые месяцы остаются), остальное удаляет.
 * Удалённые (миграция 402) остаются зачёркнутыми, под видом — когда и кто удалил; скрыть — «Действующие» в селекте.
 */
export const DeductionRegistryTabs = <Staff extends IStaffDeduction,>({
  api, canEdit, kinds, raised = false, toolbarAction, onOverlayChange,
}: IDeductionRegistryTabsProps<Staff>): ReactElement => {
  const tabsId = useId();
  const toast = useToast();
  const queryClient = useQueryClient();
  const months = useRegistryMonths();
  const [tab, setTab] = useState<DeductionTab>('month');
  const [filterOpen, setFilterOpen] = useState(false);
  const [editor, setEditor] = useState<EditorState>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [filesTarget, setFilesTarget] = useState<IFilesTarget | null>(null);
  const fileOpen = useSupplementFileOpen();
  const tabId = (key: DeductionTab) => `${tabsId}-tab-${key}`;
  const panelId = (key: DeductionTab) => `${tabsId}-panel-${key}`;

  useEffect(() => {
    onOverlayChange?.(filterOpen || editor !== null || filesTarget !== null || fileOpen.preview !== null);
  }, [filterOpen, editor, filesTarget, fileOpen.preview, onOverlayChange]);

  // 📎N — и без права правки, и у удалённого (файлы сохранены, 402); один файл открывается сразу.
  const { open: openFile } = fileOpen;
  const staffFileUrl = api.staffEditor.fileUrl;
  const plannedFileUrl = api.plannedEditor.fileUrl;
  const kindCell = useCallback((row: KindCellRow, target: IFilesTarget | null, caption: string | null = null): ReactNode => {
    const button = target && target.files.length > 0 ? (
      <button
        type="button"
        className={fileStyles.cellButton}
        title="Файлы"
        aria-label={`Файлы: ${row.full_name}, ${target.files.length}`}
        onClick={() => {
          if (target.files.length === 1) openFile(target.docId, target.files[0], target.getUrl);
          else setFilesTarget(target);
        }}
      >
        <Paperclip size={14} aria-hidden="true" />
        {target.files.length}
      </button>
    ) : null;
    const comment = row.comment ?? null;
    const deleted = isDeletedDocument(row);
    if (!deleted && !comment && !button && !caption) return undefined;
    // Под видом — участок (миграция 404) и комментарий (403), у удалённого ещё «Удалено дата · кто» (402); 📎N не
    // зачёркнут.
    const body = (
      <span className={fileStyles.reasonBody}>
        <span className={fileStyles.reasonText}>{staffDeductionKindLabel(row)}</span>
        {caption && <span className={fileStyles.reasonComment} title={caption}>{caption}</span>}
        {comment && <span className={fileStyles.reasonComment} title={comment}>{comment}</span>}
      </span>
    );
    if (deleted) return <RegistryDeletedCell row={row} aside={button}>{body}</RegistryDeletedCell>;
    return <span className={fileStyles.reasonCell}>{body}{button}</span>;
  }, [openFile]);
  const monthCellRenderers = useMemo(() => ({
    kind_name: (row: IDeductionMonthRow) => {
      const doc = row.planned ?? row.staff;
      const getUrl = row.planned ? plannedFileUrl : staffFileUrl;
      return kindCell(
        row,
        doc ? { fullName: row.full_name, docId: doc.id, files: row.files, getUrl } : null,
        row.staff ? distributionCaption(row.staff) : null,
      );
    },
  }), [kindCell, plannedFileUrl, staffFileUrl]);
  const plannedCellRenderers = useMemo(() => ({
    kind_name: (row: IPlannedDeduction) => kindCell(row, {
      fullName: row.full_name, docId: row.id, files: row.files ?? [], getUrl: plannedFileUrl,
    }),
  }), [kindCell, plannedFileUrl]);

  const staff = useQuery({
    queryKey: [...api.staffKey, 'month', months.param],
    queryFn: ({ signal }) => api.listStaff({ value: months.value, param: months.param }, signal),
    staleTime: 0,
  });
  const plannedByMonth = useQuery({
    queryKey: [...api.plannedKey, 'by-month', months.param],
    queryFn: ({ signal }) => api.planned.listByMonth(months.param, signal),
    staleTime: 0,
  });
  const planned = useQuery({
    queryKey: [...api.plannedKey, 'periods', months.param],
    queryFn: ({ signal }) => api.planned.list(months.param, signal),
    staleTime: 0,
  });
  // Строку участка (миграция 404) правят только документом — там, где есть его окно (у кадров).
  const distributionApi = api.distribution;
  const apiCanEditStaff = api.canEditStaff;
  const canEditStaff = useCallback(
    (row: Staff) => apiCanEditStaff(row) && (!isDistributionRow(row) || distributionApi !== undefined),
    [apiCanEditStaff, distributionApi],
  );
  const monthRows = useMemo(
    () => buildDeductionMonthRows(staff.data, plannedByMonth.data, canEditStaff),
    [staff.data, plannedByMonth.data, canEditStaff],
  );
  // Кнопка — пока у вида «Питание» есть признак деления по дням участка (сервер: kind null — выключено).
  const sites = useQuery({
    queryKey: [...DISTRIBUTION_KEY, 'sites'],
    queryFn: ({ signal }) => distributionApi!.sites(signal),
    enabled: canEdit && distributionApi !== undefined,
    staleTime: 60_000,
  });
  const splitKind = sites.data?.kind ?? null;

  // Записи общие с другим разделом и входят во все расчёты: перечитать всё, где видны удержания.
  const refresh = () => invalidateDeductionQueries(queryClient);

  const runRemoval = async (key: string, question: string, remove: () => Promise<unknown>) => {
    if (busyKey !== null || !window.confirm(question)) return;
    setBusyKey(key);
    try {
      await remove();
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось удалить');
    } finally {
      setBusyKey(null);
      void refresh();
    }
  };
  const removeStaff = (row: IStaffDeduction, key: string) => runRemoval(
    key,
    `Удалить удержание: ${row.full_name}, ${staffDeductionKindLabel(row)}, ${formatMonthLabel(row.month)}?`,
    () => api.removeStaff(row.id),
  );
  const removePlanned = (row: IPlannedDeduction, key: string) => runRemoval(
    key,
    plannedDeductionRemovalQuestion(row, moscowTodayIso()),
    () => api.planned.remove(row),
  );
  const { restoreMonthRow, restorePlannedRow } = useDeductionRestore({
    restoreStaff: api.restoreStaff, planned: api.planned, busyKey, setBusyKey,
  });

  /** Документ участка строки — свежий (revision и строки), не из таблицы. */
  const loadDistribution = async (id: number, key: string): Promise<IDistributionDocument | null> => {
    if (busyKey !== null || !distributionApi) return null;
    setBusyKey(key);
    try {
      return await distributionApi.get(id);
    } catch (err) {
      toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось открыть документ участка');
      return null;
    } finally {
      setBusyKey(null);
    }
  };
  const editDistribution = async (id: number, key: string) => {
    const document = await loadDistribution(id, key);
    if (document) setEditor({ mode: 'distribution', document });
  };
  const removeDistribution = async (id: number, key: string) => {
    const document = await loadDistribution(id, key);
    if (!document || !distributionApi) return;
    await runRemoval(key, distributionRemovalQuestion(document, formatMoney), () => distributionApi.remove(document.id));
  };

  const editMonthRow = (row: IDeductionMonthRow) => {
    if (row.planned) setEditor({ mode: 'planned', row: row.planned });
    else if (row.staff?.distribution_id != null) void editDistribution(row.staff.distribution_id, row.key);
    else if (row.staff) setEditor({ mode: 'staff', row: row.staff });
  };
  // Плановое из «Удержаний за месяц» — строкой периода (сумма в месяц периода, не этого месяца).
  const copyMonthRow = (row: IDeductionMonthRow) => {
    if (row.planned) setEditor({ mode: 'add-planned', source: row.planned });
    else if (row.staff) setEditor({ mode: 'add-staff', source: row.staff });
  };
  const deleteMonthRow = (row: IDeductionMonthRow) => {
    if (row.planned) void removePlanned(row.planned, row.key);
    else if (row.staff?.distribution_id != null) void removeDistribution(row.staff.distribution_id, row.key);
    else if (row.staff) void removeStaff(row.staff, row.key);
  };

  const panelProps = (key: DeductionTab) => ({
    className: tabStyles.tabPanel,
    role: 'tabpanel',
    id: panelId(key),
    'aria-labelledby': tabId(key),
    hidden: tab !== key,
    // В окне «Справочника» таблица прокручивается внутри, шапка закреплена (RegistryTable.module.css).
    ...(raised ? { 'data-registry-fill': true } : {}),
  });

  return (
    <>
      <RegistryTabs
        tabs={DEDUCTION_TABS}
        active={tab}
        onChange={setTab}
        tabId={tabId}
        panelId={panelId}
        label="Разделы удержаний"
      />

      <div {...panelProps('month')}>
        <RegistryPanel
          label="Удержания за месяц"
          columns={DEDUCTION_MONTH_COLUMNS}
          rows={monthRows}
          isLoading={staff.isLoading || plannedByMonth.isLoading}
          isError={staff.isError || plannedByMonth.isError}
          onRetry={() => { void staff.refetch(); void plannedByMonth.refetch(); }}
          rowKey={monthRowKey}
          rowLabel={rowName}
          searchText={rowName}
          fioSearch
          buildExport={buildDeductionMonthExport}
          sendExport={api.exportMonth}
          months={months}
          toolbarAction={toolbarAction}
          addAction={canEdit && splitKind ? {
            label: `${splitKind.name} на участок`, icon: Utensils, onClick: () => setEditor({ mode: 'distribution' }),
          } : undefined}
          onAdd={canEdit ? () => setEditor({ mode: 'add-staff' }) : undefined}
          onEdit={canEdit ? editMonthRow : undefined}
          onDelete={canEdit ? deleteMonthRow : undefined}
          canEditRow={canEditMonthRow}
          onCopy={canEdit ? copyMonthRow : undefined}
          canCopyRow={canCopyMonthRow}
          onRestore={canEdit ? restoreMonthRow : undefined}
          canRestoreRow={canRestoreMonthRow}
          busyKey={busyKey}
          groupRows={EMPLOYEE_ROW_GROUP}
          isDeleted={isDeletedDocument}
          isDismissed={api.listsDismissed ? isDismissedDeductionRow : undefined}
          rowTone={deductionRowTone}
          cellRenderers={monthCellRenderers}
          raisedFilters={raised}
          onFilterOpenChange={setFilterOpen}
        />
      </div>

      <div {...panelProps('planned')}>
        <RegistryPanel
          label="Плановые удержания"
          columns={PLANNED_DEDUCTION_COLUMNS}
          rows={planned.data}
          isLoading={planned.isLoading}
          isError={planned.isError}
          onRetry={() => { void planned.refetch(); }}
          rowKey={plannedRowKey}
          rowLabel={rowName}
          searchText={rowName}
          fioSearch
          buildExport={buildPlannedDeductionExport}
          sendExport={api.exportPlanned}
          months={months}
          toolbarAction={toolbarAction}
          onAdd={canEdit ? () => setEditor({ mode: 'add-planned' }) : undefined}
          onEdit={canEdit ? row => setEditor({ mode: 'planned', row }) : undefined}
          onDelete={canEdit ? row => { void removePlanned(row, plannedRowKey(row)); } : undefined}
          onCopy={canEdit ? row => setEditor({ mode: 'add-planned', source: row }) : undefined}
          onRestore={canEdit ? row => restorePlannedRow(row, plannedRowKey(row)) : undefined}
          deleteLabel="Убрать"
          canEditRow={canEditPlannedRow}
          busyKey={busyKey}
          isDeleted={isDeletedDocument}
          isDismissed={api.listsDismissed ? isDismissedDeductionRow : undefined}
          rowTone={deductionRowTone}
          cellRenderers={plannedCellRenderers}
          raisedFilters={raised}
          onFilterOpenChange={setFilterOpen}
        />
      </div>

      {filesTarget && (
        <SupplementFilesModal
          fullName={filesTarget.fullName}
          files={filesTarget.files}
          onPreview={file => openFile(filesTarget.docId, file, filesTarget.getUrl)}
          onDownload={file => fileOpen.download(filesTarget.docId, file, filesTarget.getUrl)}
          closeOnEscape={!fileOpen.preview}
          onClose={() => setFilesTarget(null)}
        />
      )}
      {fileOpen.preview && (
        <FilePreviewModal
          fileName={fileOpen.preview.fileName}
          mimeType={fileOpen.preview.mimeType}
          urlLoader={fileOpen.preview.urlLoader}
          onClose={fileOpen.closePreview}
        />
      )}

      {editor?.mode === 'add-staff' && (
        <StaffDeductionBatchForm
          kinds={kinds}
          api={api.staffEditor}
          source={editor.source}
          raised={raised}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
      {editor?.mode === 'staff' && (
        <StaffDeductionModal
          deduction={editor.row}
          kinds={kinds}
          api={api.staffEditor}
          raised={raised}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
      {editor?.mode === 'distribution' && distributionApi && (
        <DeductionDistributionModal
          api={distributionApi}
          document={editor.document}
          raised={raised}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
      {editor?.mode === 'add-planned' && (
        <PlannedDeductionBatchForm
          kinds={kinds}
          api={api.plannedEditor}
          source={editor.source}
          raised={raised}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
      {editor?.mode === 'planned' && (
        <PlannedDeductionForm
          deduction={editor.row}
          kinds={kinds}
          api={api.plannedEditor}
          raised={raised}
          onClose={() => setEditor(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
    </>
  );
};
