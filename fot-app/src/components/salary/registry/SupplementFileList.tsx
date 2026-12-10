import type { FC } from 'react';
import { Download, Eye, X } from 'lucide-react';

import { formatFileSize } from '../../../utils/attachmentFormat';
import styles from './SupplementFiles.module.css';

export interface ISupplementFileListItem {
  key: string;
  name: string;
  size: number;
  /** Передан — имя кнопкой: открыть файл (уже сохранённый). */
  onOpen?: () => void;
  /** Передан — 👁 «Просмотр» (PDF и картинки). */
  onPreview?: () => void;
  /** Передан — ⬇ «Скачать». */
  onDownload?: () => void;
  /** Передан — ✕ «Убрать файл». */
  onRemove?: () => void;
}

interface ISupplementFileListProps {
  items: readonly ISupplementFileListItem[];
  disabled?: boolean;
}

/** Строки файлов документа: имя (кнопкой — если файл можно открыть), размер, 👁 и ⬇ (если переданы), ✕. */
export const SupplementFileList: FC<ISupplementFileListProps> = ({ items, disabled = false }) => (
  <ul className={styles.list}>
    {items.map(item => (
      <li key={item.key} className={styles.item}>
        {item.onOpen ? (
          <button type="button" className={styles.nameButton} onClick={item.onOpen}>{item.name}</button>
        ) : (
          <span className={styles.name}>{item.name}</span>
        )}
        <span className={styles.size}>{formatFileSize(item.size)}</span>
        {item.onPreview && (
          <button
            type="button"
            className={styles.iconButton}
            onClick={item.onPreview}
            title="Просмотр"
            aria-label={`Просмотр: ${item.name}`}
          >
            <Eye size={16} aria-hidden="true" />
          </button>
        )}
        {item.onDownload && (
          <button
            type="button"
            className={styles.iconButton}
            onClick={item.onDownload}
            title="Скачать"
            aria-label={`Скачать: ${item.name}`}
          >
            <Download size={16} aria-hidden="true" />
          </button>
        )}
        {item.onRemove && (
          <button
            type="button"
            className={styles.remove}
            onClick={item.onRemove}
            disabled={disabled}
            title="Убрать файл"
            aria-label={`Убрать файл «${item.name}»`}
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </li>
    ))}
  </ul>
);
