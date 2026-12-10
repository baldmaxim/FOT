import type { FC } from 'react';

import { PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH } from '../../../utils/plannedSupplementComment';
import { ClearableInput } from '../../ui/ClearableInput';
import styles from '../../ui/registry/RegistryFormModal.module.css';
import { SupplementFilesField } from '../../salary/registry/SupplementFilesField';
import type { DeductionAttachments } from './useDeductionAttachments';

interface IDeductionAttachmentFieldsProps {
  attachments: DeductionAttachments;
  disabled: boolean;
  commentInvalid: boolean;
  describedBy?: string;
  /** Поле изменили — снять ошибку формы. */
  onEdit: () => void;
  /** Файлы не выбраны (тип, размер, лимит) — показать ошибку формы. */
  onError: (message: string) => void;
}

/**
 * «Комментарий» и «Файлы» окна удержания (миграция 403) — как у разовой доплаты: на сумму не влияют; файлы — приказ,
 * служебка, акт (PDF, картинки, DOC/DOCX, до 10). Сохраняются вместе с удержанием по «Сохранить».
 */
export const DeductionAttachmentFields: FC<IDeductionAttachmentFieldsProps> = ({
  attachments, disabled, commentInvalid, describedBy, onEdit, onError,
}) => (
  <>
    <label className={styles.field}>
      <span className={styles.label}>Комментарий</span>
      <ClearableInput
        value={attachments.comment}
        onValueChange={value => { attachments.setComment(value); onEdit(); }}
        maxLength={PLANNED_SUPPLEMENT_COMMENT_MAX_LENGTH}
        autoComplete="off"
        disabled={disabled}
        aria-invalid={commentInvalid || undefined}
        aria-describedby={describedBy}
        clearLabel="Очистить комментарий"
      />
    </label>

    <SupplementFilesField
      kept={attachments.keptFiles}
      staged={attachments.newFiles}
      onPick={picked => {
        const message = attachments.pick(picked);
        if (message) onError(message);
        else onEdit();
      }}
      onRemoveKept={fileId => { attachments.removeKept(fileId); onEdit(); }}
      onRemoveStaged={index => { attachments.removeStaged(index); onEdit(); }}
      onOpenKept={attachments.openKept}
      disabled={disabled}
    />
  </>
);
