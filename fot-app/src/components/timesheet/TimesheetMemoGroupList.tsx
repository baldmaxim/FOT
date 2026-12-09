import type { FC } from 'react';
import { AttachmentList } from './AttachmentList';
import {
  timesheetApprovalService,
  type IApprovalAttachment,
  type ITimesheetMemoGroup,
} from '../../services/timesheetApprovalService';
import { formatMemoGroupTitle } from '../../utils/timesheetMemoGroups';
import styles from './TimesheetMemoGroupList.module.css';

interface ITimesheetMemoGroupListProps {
  groups: ITimesheetMemoGroup[];
}

const loadUrl = async (att: IApprovalAttachment, disposition: 'inline' | 'attachment'): Promise<string> => {
  const direct = disposition === 'inline' ? att.preview_url : att.download_url;
  if (direct) return direct;
  const { download_url } = await timesheetApprovalService.getAttachmentDownloadUrl(att.document_id, disposition);
  return download_url;
};

/** «Служебки»: по подаче — заголовок (чей табель, период, статус) и её файлы, только просмотр. */
export const TimesheetMemoGroupList: FC<ITimesheetMemoGroupListProps> = ({ groups }) => (
  <div className={styles.groups}>
    {groups.map(group => (
      <section key={group.approval_id} className={styles.group}>
        <div className={styles.title}>{formatMemoGroupTitle(group)}</div>
        <AttachmentList attachments={group.files} urlLoader={loadUrl} grouped={false} wrapNames />
      </section>
    ))}
  </div>
);
