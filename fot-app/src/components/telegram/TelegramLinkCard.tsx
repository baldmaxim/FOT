import { useEffect, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Send } from 'lucide-react';
import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { telegramService, TELEGRAM_STATUS_QK, type ITelegramStatus } from '../../services/telegramService';
import styles from './TelegramLinkCard.module.css';

/** Сколько ждём привязку после перехода по ссылке: опрос раз в 3 с, не дольше 2 минут. */
const LINK_WAIT_MS = 120_000;
const LINK_POLL_MS = 3_000;

/**
 * Строка «Подключить Telegram» в шапке колокольчика: уведомления руководителю в бот.
 * Скрыта, если бот не настроен или учётке уведомления в Telegram не положены.
 */
export const TelegramLinkCard: FC = () => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [waitStartedAt, setWaitStartedAt] = useState<number | null>(null);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  const statusQuery = useQuery<ITelegramStatus>({
    queryKey: TELEGRAM_STATUS_QK,
    queryFn: () => telegramService.getStatus(),
    staleTime: 60_000,
    // В приложении refetchOnMount выключен: без него привязка из другой вкладки не видна до перезагрузки.
    refetchOnMount: true,
    retry: false,
    // Бот открывается в новой вкладке — эта становится скрытой, а опрос нужен именно тогда.
    refetchIntervalInBackground: true,
    refetchInterval: (query) => (
      waitStartedAt !== null && query.state.data?.linked !== true && Date.now() - waitStartedAt < LINK_WAIT_MS
        ? LINK_POLL_MS
        : false
    ),
  });

  // Через 2 минуты перестаём ждать: подсказка уходит, опрос уже остановлен refetchInterval.
  useEffect(() => {
    if (waitStartedAt === null) return undefined;
    const timer = window.setTimeout(() => {
      setWaitStartedAt(null);
      setLinkUrl(null);
    }, LINK_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [waitStartedAt]);

  const status = statusQuery.data;
  if (!status || !status.configured || !status.eligible) return null;

  const linked = status.linked;
  const waiting = waitStartedAt !== null && !linked;

  const handleConnect = async () => {
    // iOS PWA блокирует окно, открытое после await: открываем пустое синхронно в обработчике клика, адрес — потом.
    const popup = window.open('', '_blank');
    setBusy(true);
    try {
      const link = await telegramService.createLink();
      if (popup) {
        popup.opener = null;
        popup.location.href = link.url;
      } else {
        window.location.href = link.url;
      }
      setLinkUrl(link.url);
      setWaitStartedAt(Date.now());
    } catch (error) {
      popup?.close();
      toast.error(error instanceof ApiError ? error.message : 'Не удалось создать ссылку на бота');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async () => {
    setBusy(true);
    try {
      await telegramService.unlink();
      queryClient.setQueryData<ITelegramStatus>(TELEGRAM_STATUS_QK, prev => (
        prev ? { ...prev, linked: false, username: null, linked_at: null } : prev
      ));
      setConfirmUnlink(false);
      toast.success('Telegram отключён');
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'Не удалось отключить Telegram');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.card}>
      <div className={styles.row}>
        <span className={styles.icon} aria-hidden="true"><Send size={14} /></span>
        {linked ? (
          <span className={styles.text}>
            Telegram: <b>{status.username ? `@${status.username}` : 'подключён'}</b>
          </span>
        ) : (
          <span className={styles.text}>Уведомления в Telegram</span>
        )}
        {linked && !confirmUnlink && (
          <button type="button" className={styles.action} onClick={() => setConfirmUnlink(true)} disabled={busy}>
            Отключить
          </button>
        )}
        {!linked && (
          <button type="button" className={`${styles.action} ${styles.primary}`} onClick={handleConnect} disabled={busy}>
            {waiting ? 'Ссылка ещё раз' : 'Подключить'}
          </button>
        )}
      </div>
      {linked && confirmUnlink && (
        <div className={styles.confirm}>
          <span className={styles.confirmText}>Отключить уведомления в Telegram?</span>
          <button type="button" className={`${styles.action} ${styles.danger}`} onClick={handleUnlink} disabled={busy}>
            Отключить
          </button>
          <button type="button" className={styles.action} onClick={() => setConfirmUnlink(false)} disabled={busy}>
            Нет
          </button>
        </div>
      )}
      {waiting && (
        <p className={styles.hint} role="status">
          Откройте бота и нажмите «Старт». Ссылка действует 15 минут.
          {linkUrl && (
            <>
              {' '}
              <a className={styles.link} href={linkUrl} target="_blank" rel="noopener noreferrer">Открыть бота</a>
            </>
          )}
        </p>
      )}
    </div>
  );
};
