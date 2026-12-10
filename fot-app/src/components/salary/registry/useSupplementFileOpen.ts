import { useCallback, useMemo, useState } from 'react';

import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import type { DocumentFileUrl } from '../../../services/documentFilesRequest';
import { payrollRegistryService, type IPayrollSupplementFile } from '../../../services/payrollRegistryService';
import { isPreviewableSupplementFile } from '../../../utils/payrollSupplementFiles';
import type { FileDisposition } from '../../documents/FileViewer';

interface IPreviewTarget {
  docId: number;
  file: IPayrollSupplementFile;
  getUrl: DocumentFileUrl;
}

export interface ISupplementFilePreview {
  fileName: string;
  mimeType: string;
  /** Стабильна на всё время просмотра: FileViewer перезапрашивает ссылку при её смене. */
  urlLoader: (disposition: FileDisposition) => Promise<string>;
}

/**
 * Открыть файл документа по клику (ссылку сервер выдаёт только тогда): PDF и картинки — в просмотрщике
 * (preview → FilePreviewModal), DOC/DOCX — сразу скачиваются; download — скачать любой. getUrl — путь документа:
 * по умолчанию разовая доплата, у удержаний (миграция 403) — свой у разового и планового, поэтому передаётся при
 * каждом открытии (в «Удержаниях за месяц» строки обоих видов). Пока открыт просмотр, окна под ним не закрываются по
 * Escape — проверяйте preview.
 */
export const useSupplementFileOpen = (defaultGetUrl: DocumentFileUrl = payrollRegistryService.getSupplementFileUrl) => {
  const toast = useToast();
  const [target, setTarget] = useState<IPreviewTarget | null>(null);

  const download = useCallback((docId: number, file: IPayrollSupplementFile, getUrl: DocumentFileUrl = defaultGetUrl) => {
    void getUrl(docId, file.id, 'attachment')
      .then(url => {
        // Content-Disposition: attachment у ссылки — браузер скачивает файл, не уходя со страницы.
        const link = document.createElement('a');
        link.href = url;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
      })
      .catch((err: unknown) => {
        toast.error(err instanceof ApiError && err.message ? err.message : 'Не удалось скачать файл');
      });
  }, [defaultGetUrl, toast]);

  const open = useCallback((docId: number, file: IPayrollSupplementFile, getUrl: DocumentFileUrl = defaultGetUrl) => {
    if (isPreviewableSupplementFile(file.mime_type)) {
      setTarget({ docId, file, getUrl });
      return;
    }
    download(docId, file, getUrl);
  }, [defaultGetUrl, download]);

  const preview = useMemo<ISupplementFilePreview | null>(() => (target && {
    fileName: target.file.file_name,
    mimeType: target.file.mime_type,
    urlLoader: disposition => target.getUrl(target.docId, target.file.id, disposition),
  }), [target]);

  const closePreview = useCallback(() => setTarget(null), []);

  return { open, download, preview, closePreview };
};
