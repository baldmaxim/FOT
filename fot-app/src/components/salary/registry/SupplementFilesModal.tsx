import { useId, type FC } from 'react';
import { X } from 'lucide-react';

import type { IPayrollSupplementFile } from '../../../services/payrollRegistryService';
import { ModalShell } from '../../ui/ModalShell';
import formStyles from '../../ui/registry/RegistryFormModal.module.css';
import { isPreviewableSupplementFile } from '../../../utils/payrollSupplementFiles';
import { SupplementFileList } from './SupplementFileList';

interface ISupplementFilesModalProps {
  fullName: string;
  files: readonly IPayrollSupplementFile[];
  /** 👁 — у PDF и картинок. */
  onPreview: (file: IPayrollSupplementFile) => void;
  /** ⬇ — у всех. */
  onDownload: (file: IPayrollSupplementFile) => void;
  /** false — поверх открыт просмотр файла: Escape закрывает только его. */
  closeOnEscape: boolean;
  onClose: () => void;
}

/**
 * Файлы документа из таблицы (разовая доплата, удержание — 403): 👁 «Просмотр» у PDF и картинок, ⬇ «Скачать» у всех —
 * и без права правки, и у удалённого документа.
 */
export const SupplementFilesModal: FC<ISupplementFilesModalProps> = ({
  fullName, files, onPreview, onDownload, closeOnEscape, onClose,
}) => {
  const titleId = useId();
  return (
    <ModalShell
      onClose={onClose}
      overlayClassName={`${formStyles.overlay} ${formStyles.overlayRaised}`}
      containerClassName={formStyles.container}
      closeOnEscape={closeOnEscape}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <>
          <header className={formStyles.header}>
            <h2 id={titleId} className={formStyles.title}>Файлы: {fullName}</h2>
            <button type="button" className={formStyles.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <div className={formStyles.body}>
            <SupplementFileList
              items={files.map(file => ({
                key: String(file.id),
                name: file.file_name,
                size: file.file_size,
                onPreview: isPreviewableSupplementFile(file.mime_type) ? () => onPreview(file) : undefined,
                onDownload: () => onDownload(file),
              }))}
            />
          </div>
        </>
      )}
    </ModalShell>
  );
};
