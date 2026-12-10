import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import type { CopyObjectCommandInput, PutObjectCommandInput } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { settingsService } from './settings.service.js';
import { randomUUID } from 'crypto';
import path from 'path';

const URL_EXPIRY = 3600;

let cachedClient: S3Client | null = null;
let cachedBucket: string = '';
let cachedKmsKeyId: string = '';
let cachedHash: string = '';

export const sanitizeS3Value = (raw: string): string => raw.trim();

export const sanitizeS3Endpoint = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
};

export type S3ClientConfig = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  region: string;
  forcePathStyle: boolean;
  kmsKeyId?: string;
};

export const buildS3Endpoint = (cfg: Pick<S3ClientConfig, 'accountId' | 'endpoint'>): string => {
  if (cfg.endpoint) return cfg.endpoint;
  return `https://${cfg.accountId}.r2.cloudflarestorage.com`;
};

export const createS3Client = (cfg: S3ClientConfig): S3Client => new S3Client({
  region: cfg.region || 'auto',
  endpoint: buildS3Endpoint(cfg),
  forcePathStyle: cfg.forcePathStyle,
  credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
});

const getR2 = async (): Promise<{ client: S3Client | null; bucket: string; kmsKeyId: string; enabled: boolean }> => {
  const cfg = await settingsService.getR2Config();
  if (!cfg.enabled) {
    return { client: null, bucket: '', kmsKeyId: '', enabled: false };
  }

  const hash = `${cfg.accountId}:${cfg.accessKeyId}:${cfg.secretAccessKey}:${cfg.bucketName}:${cfg.endpoint}:${cfg.region}:${cfg.forcePathStyle}:${cfg.kmsKeyId}`;
  if (hash !== cachedHash) {
    cachedClient = createS3Client({
      accountId: cfg.accountId,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      endpoint: cfg.endpoint,
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
    });
    cachedBucket = cfg.bucketName;
    cachedKmsKeyId = cfg.kmsKeyId;
    cachedHash = hash;
  }

  return { client: cachedClient, bucket: cachedBucket, kmsKeyId: cachedKmsKeyId, enabled: true };
};

export const r2Service = {
  invalidateCachedConfig: (): void => {
    cachedClient = null;
    cachedBucket = '';
    cachedKmsKeyId = '';
    cachedHash = '';
  },

  /**
   * Read-only листинг объектов по префиксу (все страницы). Нужен диагностическим
   * отчётам, например поиску сирот служебных записок; ничего не изменяет.
   */
  listObjects: async (prefix: string): Promise<Array<{ key: string; size: number; lastModified: Date | null }>> => {
    const { client, bucket } = await getR2();
    if (!client) throw new Error('R2 не настроен');
    const out: Array<{ key: string; size: number; lastModified: Date | null }> = [];
    let token: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: token,
      }));
      for (const item of page.Contents ?? []) {
        if (item.Key) out.push({ key: item.Key, size: item.Size ?? 0, lastModified: item.LastModified ?? null });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  },

  isEnabledAsync: async (): Promise<boolean> => {
    const { enabled } = await getR2();
    return enabled;
  },

  generateKey: (employeeId: number | string, fileName: string): string => {
    const ext = path.extname(fileName) || '.bin';
    return `documents/${employeeId}/${randomUUID()}${ext}`;
  },

  generateChatKey: (conversationId: string, fileName: string): string => {
    const ext = path.extname(fileName) || '.bin';
    return `chat/${conversationId}/${randomUUID()}${ext}`;
  },

  /**
   * Служебная записка к записи чёрного списка. Ключ ДЕТЕРМИНИРОВАН (sha256
   * содержимого, а не randomUUID): тот же файл к той же записи всегда ложится в
   * один объект, поэтому повтор загрузки перезаписывает его тем же содержимым.
   */
  generateBlacklistMemoKey: (entryId: string, sha256: string, fileName: string): string => {
    const ext = path.extname(fileName).toLowerCase() || '.bin';
    return `blacklist/${entryId}/${sha256}${ext}`;
  },

  generateHiringRequestKey: (requestId: number | string, fileName: string): string => {
    const ext = path.extname(fileName) || '.bin';
    return `hiring/${requestId}/${randomUUID()}${ext}`;
  },

  /** Файл разовой доплаты «Зарплаты» (миграция 354). */
  generatePayrollSupplementKey: (employeeId: number, ext: string): string =>
    `payroll-supplements/${employeeId}/${randomUUID()}${ext || '.bin'}`,

  /**
   * Файл удержания (миграция 403): без сотрудника в ключе — на один объект ссылаются строки нескольких удержаний
   * (пакет на нескольких, «Копировать»).
   */
  generatePayrollDeductionKey: (ext: string): string => `payroll-deductions/${randomUUID()}${ext || '.bin'}`,

  /** Файл шаблона графика работы (миграция 376). */
  generateWorkScheduleKey: (scheduleId: string, ext: string): string =>
    `work-schedules/${scheduleId}/${randomUUID()}${ext || '.bin'}`,

  /** Файл компенсации аренды сотрудника (миграция 380). */
  generateCompensationFileKey: (employeeId: number, ext: string): string =>
    `dormitory-compensation/${employeeId}/${randomUUID()}${ext || '.bin'}`,

  generateUploadUrl: async (key: string, contentType: string): Promise<{ url: string; headers: Record<string, string> }> => {
    const { client, bucket, kmsKeyId } = await getR2();
    if (!client) throw new Error('R2 не настроен');

    const putInput: PutObjectCommandInput = { Bucket: bucket, Key: key, ContentType: contentType };
    const headers: Record<string, string> = {};
    const unhoistableHeaders = new Set<string>();

    if (kmsKeyId) {
      putInput.ServerSideEncryption = 'aws:kms';
      putInput.SSEKMSKeyId = kmsKeyId;
      headers['x-amz-server-side-encryption'] = 'aws:kms';
      headers['x-amz-server-side-encryption-aws-kms-key-id'] = kmsKeyId;
      unhoistableHeaders.add('x-amz-server-side-encryption');
      unhoistableHeaders.add('x-amz-server-side-encryption-aws-kms-key-id');
    }

    const command = new PutObjectCommand(putInput);
    const url = await getSignedUrl(client, command, { expiresIn: URL_EXPIRY, unhoistableHeaders });
    return { url, headers };
  },

  uploadObject: async (key: string, body: Buffer, contentType: string): Promise<void> => {
    const { client, bucket, kmsKeyId } = await getR2();
    if (!client) throw new Error('R2 не настроен');
    const input: PutObjectCommandInput = { Bucket: bucket, Key: key, Body: body, ContentType: contentType };
    if (kmsKeyId) {
      input.ServerSideEncryption = 'aws:kms';
      input.SSEKMSKeyId = kmsKeyId;
    }
    await client.send(new PutObjectCommand(input));
  },

  /**
   * Копия объекта внутри бакета (без скачивания): тип и метаданные — как у исходного, шифрование — как у uploadObject.
   * Разовая доплата нескольким сотрудникам: у каждой доплаты свой объект, удаление одной не трогает другие.
   */
  copyObject: async (sourceKey: string, targetKey: string): Promise<void> => {
    const { client, bucket, kmsKeyId } = await getR2();
    if (!client) throw new Error('R2 не настроен');
    const input: CopyObjectCommandInput = {
      Bucket: bucket,
      Key: targetKey,
      CopySource: `${bucket}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
    };
    if (kmsKeyId) {
      input.ServerSideEncryption = 'aws:kms';
      input.SSEKMSKeyId = kmsKeyId;
    }
    await client.send(new CopyObjectCommand(input));
  },

  generateDownloadUrl: async (
    key: string,
    fileName?: string,
    disposition: 'inline' | 'attachment' = 'attachment',
    /** Срок ссылки в секундах; по умолчанию час. */
    expiresIn: number = URL_EXPIRY,
  ): Promise<string> => {
    const { client, bucket } = await getR2();
    if (!client) throw new Error('R2 не настроен');
    // R2/S3 принимают в headers только ASCII. Браузер при сохранении уважает
    // именно ResponseContentDisposition (атрибут <a download> для
    // кросс-доменных URL игнорируется). Формируем по RFC 5987:
    //   filename="ASCII-fallback"; filename*=UTF-8''<percent-encoded UTF-8>
    // disposition=inline нужен для предпросмотра (img/iframe), attachment — для скачивания.
    let responseContentDisposition: string | undefined;
    if (fileName) {
      const asciiFallback = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
      const utf8Encoded = encodeURIComponent(fileName).replace(/['()]/g, escape);
      responseContentDisposition = `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
    } else if (disposition === 'inline') {
      responseContentDisposition = 'inline';
    }
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: responseContentDisposition,
    });
    return getSignedUrl(client, command, { expiresIn });
  },

  deleteObject: async (key: string): Promise<void> => {
    const { client, bucket } = await getR2();
    if (!client) throw new Error('R2 не настроен');
    const command = new DeleteObjectCommand({ Bucket: bucket, Key: key });
    await client.send(command);
  },
};
