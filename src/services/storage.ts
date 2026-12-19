import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Storage as GoogleCloudStorage } from '@google-cloud/storage';
import {
  BlobServiceClient,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
} from '@azure/storage-blob';

import { logger } from './logger.js';
export interface StoragePresignedUploadResult {
  uploadUrl: string;
  headers?: Record<string, string>;
}

/**
 * Network endpoint of a configured storage backend, used for startup reachability checks.
 */
export interface StorageEndpointInfo {
  host: string;
  port: number;
  /** Base URL of the storage service, for human-readable diagnostics. */
  display: string;
}

export interface BlobStorageProvider {
  readonly providerName: string;
  readonly bucketOrContainerName: string;
  /** Resolves the network endpoint of the configured backend for startup checks. */
  getEndpointInfo(): StorageEndpointInfo;
  /**
   * Verifies the backend is usable: credentials resolve and the bucket/container
   * exists (creating it if missing). Throws with a clear message on failure.
   */
  verifyUsable(): Promise<void>;
  /**
   * Configures bucket/container CORS rules for browser uploads. Best-effort:
   * failures are logged as warnings and never abort startup.
   */
  configureCors(): Promise<void>;
  getPresignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds?: number
  ): Promise<StoragePresignedUploadResult>;
  getPresignedDownloadUrl(key: string, expiresInSeconds?: number): Promise<string>;
}

/**
 * Resolves allowed CORS origins for object storage buckets/containers.
 *
 * Uses `STORAGE_CORS_ORIGINS` (comma-separated) when set; defaults to `['*']` in
 * non-production environments so local emulators (Azurite, MinIO) work out of the box.
 *
 * @returns List of allowed origin strings, or empty array when CORS configuration is skipped.
 */
function resolveStorageCorsOrigins(): string[] {
  const raw = process.env.STORAGE_CORS_ORIGINS;
  if (raw !== undefined) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return process.env.NODE_ENV === 'production' ? [] : ['*'];
}

/**
 * Extracts a readable message from an unknown error value.
 *
 * @param err - Unknown error value.
 * @returns The error message, or the stringified value.
 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Detects S3 "bucket does not exist" errors (404 / NoSuchBucket).
 *
 * @param err - Unknown error value from an S3 operation.
 * @returns True when the error indicates the bucket is missing.
 */
function isS3BucketMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null | undefined;
  return (
    e?.name === 'NotFound' || e?.name === 'NoSuchBucket' || e?.$metadata?.httpStatusCode === 404
  );
}

/**
 * Detects S3 "bucket already owned by you" errors (creation race).
 *
 * @param err - Unknown error value from an S3 operation.
 * @returns True when the bucket exists and is owned by the current credentials.
 */
function isS3BucketAlreadyOwned(err: unknown): boolean {
  return (err as { name?: string } | null | undefined)?.name === 'BucketAlreadyOwnedByYou';
}

/**
 * Detects GCS "already exists" errors (creation race).
 *
 * @param err - Unknown error value from a GCS operation.
 * @returns True when the bucket already exists.
 */
function isGcsAlreadyExists(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === 409 || /already exists/i.test(errorMessage(err));
}

/**
 * AWS S3 storage provider implementation (also supports MinIO, LocalStack, Cloudflare R2, Ceph, etc.).
 */
export class S3StorageProvider implements BlobStorageProvider {
  readonly providerName = 's3';
  readonly bucketOrContainerName: string;
  private readonly client: S3Client;

  /**
   * @param client - Optional pre-configured S3 client; built from environment
   * configuration when omitted.
   */
  constructor(client?: S3Client) {
    this.bucketOrContainerName = process.env.S3_BUCKET || 'zen-reports';
    const endpoint = process.env.S3_ENDPOINT;
    const region = process.env.AWS_REGION || 'us-east-1';
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

    this.client =
      client ??
      new S3Client({
        ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
        region,
        ...(accessKeyId && secretAccessKey
          ? {
              credentials: {
                accessKeyId,
                secretAccessKey,
              },
            }
          : {}),
      });
  }

  /**
   * Resolves the network endpoint of the configured S3 service for startup reachability checks.
   */
  getEndpointInfo(): StorageEndpointInfo {
    const base =
      process.env.S3_ENDPOINT ||
      `https://s3.${process.env.AWS_REGION || 'us-east-1'}.amazonaws.com`;
    const url = new URL(base);
    return {
      host: url.hostname,
      port: url.port ? parseInt(url.port, 10) : url.protocol === 'http:' ? 80 : 443,
      display: base.replace(/\/+$/, ''),
    };
  }

  /**
   * Verifies the S3 backend is usable: credentials resolve and the bucket exists,
   * creating it if missing. Throws with a clear message on failure.
   *
   * @returns Resolves when the bucket is verified or created.
   */
  async verifyUsable(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucketOrContainerName }));
      return;
    } catch (err) {
      if (!isS3BucketMissing(err)) {
        throw new Error(
          `S3 bucket "${this.bucketOrContainerName}" is inaccessible: ${errorMessage(err)}`,
          { cause: err }
        );
      }
    }

    logger.info({ bucket: this.bucketOrContainerName }, 'Creating S3 bucket');
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucketOrContainerName }));
    } catch (err) {
      if (isS3BucketAlreadyOwned(err)) return;
      throw new Error(
        `S3 bucket "${this.bucketOrContainerName}" is missing and could not be created: ${errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  /**
   * Configures S3 bucket CORS rules for browser uploads. Best-effort: failures
   * are logged as warnings and never abort startup.
   */
  async configureCors(): Promise<void> {
    const corsOrigins = resolveStorageCorsOrigins();
    if (corsOrigins.length === 0) return;
    try {
      await this.client.send(
        new PutBucketCorsCommand({
          Bucket: this.bucketOrContainerName,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: corsOrigins,
                AllowedMethods: ['GET', 'HEAD', 'PUT'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        })
      );
    } catch (err) {
      logger.warn({ error: errorMessage(err) }, 'S3 CORS init notice');
    }
  }

  /**
   * Generates a presigned PUT URL for uploading attachments to S3 directly from client.
   *
   * @param key - Destination object key in bucket.
   * @param contentType - MIME type of the file.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Object with uploadUrl.
   */
  async getPresignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds = 3600
  ): Promise<StoragePresignedUploadResult> {
    const command = new PutObjectCommand({
      Bucket: this.bucketOrContainerName,
      Key: key,
      ContentType: contentType,
    });
    const uploadUrl = await getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
    return { uploadUrl };
  }

  /**
   * Generates a presigned GET URL for viewing private attachments in S3.
   *
   * @param key - Object key in bucket.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Presigned download URL.
   */
  async getPresignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucketOrContainerName,
      Key: key,
    });
    return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
  }
}

/**
 * Google Cloud Storage provider implementation.
 */
export class GcpStorageProvider implements BlobStorageProvider {
  readonly providerName = 'gcp';
  readonly bucketOrContainerName: string;
  private readonly storage: GoogleCloudStorage;
  private readonly emulatorHost?: string;

  /**
   * @param storage - Optional pre-configured Google Cloud Storage client; built
   * from environment configuration when omitted.
   */
  constructor(storage?: GoogleCloudStorage) {
    this.bucketOrContainerName =
      process.env.GCS_BUCKET || process.env.GCP_STORAGE_BUCKET || 'zen-reports';

    const projectId = process.env.GCP_PROJECT_ID;
    const keyFilename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    this.emulatorHost = process.env.STORAGE_EMULATOR_HOST?.replace(/\/+$/, '');

    this.storage =
      storage ??
      new GoogleCloudStorage({
        projectId: projectId || undefined,
        ...(this.emulatorHost
          ? { apiEndpoint: this.emulatorHost }
          : { keyFilename: keyFilename || undefined }),
      });
  }

  /**
   * Resolves the network endpoint of the configured GCS service for startup reachability checks.
   */
  getEndpointInfo(): StorageEndpointInfo {
    const base = this.emulatorHost || 'https://storage.googleapis.com';
    const url = new URL(base);
    return {
      host: url.hostname,
      port: url.port ? parseInt(url.port, 10) : 443,
      display: base.replace(/\/+$/, ''),
    };
  }

  /**
   * Verifies the GCS backend is usable: credentials resolve and the bucket exists,
   * creating it if missing. Throws with a clear message on failure.
   *
   * Against the GCS emulator (`STORAGE_EMULATOR_HOST`), the bucket check and
   * creation go over plain HTTP instead of the SDK: `@google-cloud/storage`
   * requires credentials even when pointed at an emulator, so the SDK path
   * cannot be used there. Keep this branch covered by tests.
   *
   * @returns Resolves when the bucket is verified or created.
   */
  async verifyUsable(): Promise<void> {
    if (this.emulatorHost) {
      const checkRes = await fetch(
        `${this.emulatorHost}/storage/v1/b/${encodeURIComponent(this.bucketOrContainerName)}`
      );
      if (checkRes.status === 404) {
        logger.info({ bucket: this.bucketOrContainerName }, 'Creating GCS bucket');
        const projectId = process.env.GCP_PROJECT_ID || 'test-project';
        const createRes = await fetch(
          `${this.emulatorHost}/storage/v1/b?project=${encodeURIComponent(projectId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: this.bucketOrContainerName }),
          }
        );
        if (!createRes.ok) {
          throw new Error(
            `GCS emulator bucket "${this.bucketOrContainerName}" could not be created: HTTP ${createRes.status}`
          );
        }
        return;
      }
      if (!checkRes.ok) {
        throw new Error(
          `GCS emulator bucket "${this.bucketOrContainerName}" is inaccessible: HTTP ${checkRes.status}`
        );
      }
      return;
    }

    const bucket = this.storage.bucket(this.bucketOrContainerName);
    let exists: boolean;
    try {
      [exists] = await bucket.exists();
    } catch (err) {
      throw new Error(
        `GCS bucket "${this.bucketOrContainerName}" is inaccessible: ${errorMessage(err)}`,
        { cause: err }
      );
    }
    if (!exists) {
      logger.info({ bucket: this.bucketOrContainerName }, 'Creating GCS bucket');
      try {
        await bucket.create();
      } catch (err) {
        if (isGcsAlreadyExists(err)) return;
        throw new Error(
          `GCS bucket "${this.bucketOrContainerName}" is missing and could not be created: ${errorMessage(err)}`,
          { cause: err }
        );
      }
    }
  }

  /**
   * Configures GCS bucket CORS rules for browser uploads. Best-effort: failures
   * are logged as warnings and never abort startup.
   */
  async configureCors(): Promise<void> {
    const corsOrigins = resolveStorageCorsOrigins();
    if (corsOrigins.length === 0) return;
    try {
      await this.storage.bucket(this.bucketOrContainerName).setCorsConfiguration([
        {
          origin: corsOrigins,
          method: ['GET', 'HEAD', 'PUT'],
          responseHeader: ['Content-Type'],
          maxAgeSeconds: 3600,
        },
      ]);
    } catch (err) {
      logger.warn({ error: errorMessage(err) }, 'GCS CORS init notice');
    }
  }

  /**
   * Generates a presigned V4 PUT URL for uploading attachments to GCS.
   *
   * @param key - Destination object key in bucket.
   * @param contentType - MIME type of the file.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Object with uploadUrl.
   */
  async getPresignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds = 3600
  ): Promise<StoragePresignedUploadResult> {
    if (this.emulatorHost) {
      return {
        uploadUrl: `${this.emulatorHost}/upload/storage/v1/b/${this.bucketOrContainerName}/o?uploadType=media&name=${encodeURIComponent(key)}`,
      };
    }

    const bucket = this.storage.bucket(this.bucketOrContainerName);
    const file = bucket.file(key);

    const [uploadUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'write',
      expires: Date.now() + expiresInSeconds * 1000,
      contentType,
    });

    return { uploadUrl };
  }

  /**
   * Generates a presigned V4 GET URL for viewing attachments from GCS.
   *
   * @param key - Object key in bucket.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Presigned download URL.
   */
  async getPresignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    if (this.emulatorHost) {
      return `${this.emulatorHost}/storage/v1/b/${this.bucketOrContainerName}/o/${encodeURIComponent(key)}?alt=media`;
    }

    const bucket = this.storage.bucket(this.bucketOrContainerName);
    const file = bucket.file(key);

    const [downloadUrl] = await file.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + expiresInSeconds * 1000,
    });

    return downloadUrl;
  }
}

/**
 * Resolves the Azure Blob service base URL from a storage connection string,
 * falling back to the well-known default endpoint for the account.
 *
 * @param connectionString - Azure Storage connection string.
 * @param accountName - Resolved storage account name.
 * @returns Base URL of the Blob service.
 */
function parseAzureServiceUrl(connectionString: string, accountName: string): string {
  const blobEndpoint = /(?:^|;)\s*BlobEndpoint\s*=\s*([^;]+)/i.exec(connectionString);
  if (blobEndpoint) return blobEndpoint[1].trim();
  const endpoint = /(?:^|;)\s*Endpoint\s*=\s*([^;]+)/i.exec(connectionString);
  if (endpoint) return endpoint[1].trim();
  return `https://${accountName}.blob.core.windows.net`;
}

/**
 * Azure Blob Storage provider implementation.
 */
export class AzureStorageProvider implements BlobStorageProvider {
  readonly providerName = 'azure';
  readonly bucketOrContainerName: string;
  private readonly connectionString?: string;
  private client?: BlobServiceClient;
  private readonly accountName: string;
  private readonly accountKey: string;
  private readonly serviceUrl: string;

  /**
   * @param client - Optional pre-configured Blob service client; built lazily
   * from environment configuration when omitted.
   */
  constructor(client?: BlobServiceClient) {
    this.bucketOrContainerName =
      process.env.AZURE_STORAGE_CONTAINER || process.env.AZURE_CONTAINER_NAME || 'zen-reports';
    this.accountName = process.env.AZURE_STORAGE_ACCOUNT_NAME || '';
    this.accountKey = process.env.AZURE_STORAGE_ACCOUNT_KEY || '';
    this.connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING;
    this.client = client;

    if (this.connectionString) {
      if (!this.accountName) {
        const match = this.connectionString.match(/AccountName=([^;]+)/i);
        if (match) this.accountName = match[1];
      }
      if (!this.accountKey) {
        const match = this.connectionString.match(/AccountKey=([^;]+)/i);
        if (match) this.accountKey = match[1];
      }
      this.serviceUrl = parseAzureServiceUrl(this.connectionString, this.accountName);
    } else {
      this.serviceUrl = `https://${this.accountName}.blob.core.windows.net`;
    }
  }

  /**
   * Lazily constructs the Blob service client so that missing Azure credentials
   * surface during the startup usability check with a clear message, instead of
   * crashing at module load time. Retries are disabled so an unreachable endpoint
   * fails fast during startup instead of hanging on retry backoff.
   */
  private get blobServiceClient(): BlobServiceClient {
    if (!this.client) {
      if (this.connectionString) {
        this.client = BlobServiceClient.fromConnectionString(this.connectionString, {
          retryOptions: { maxTries: 1 },
        });
      } else {
        if (!this.accountName || !this.accountKey) {
          throw new Error(
            'Azure Storage requires AZURE_STORAGE_CONNECTION_STRING or both AZURE_STORAGE_ACCOUNT_NAME and AZURE_STORAGE_ACCOUNT_KEY.'
          );
        }
        this.client = new BlobServiceClient(
          this.serviceUrl,
          new StorageSharedKeyCredential(this.accountName, this.accountKey),
          { retryOptions: { maxTries: 1 } }
        );
      }
    }
    return this.client;
  }

  /**
   * Resolves the network endpoint of the configured Azure Blob service for startup reachability checks.
   */
  getEndpointInfo(): StorageEndpointInfo {
    const url = new URL(this.serviceUrl);
    return {
      host: url.hostname,
      port: url.port ? parseInt(url.port, 10) : url.protocol === 'http:' ? 80 : 443,
      display: this.serviceUrl.replace(/\/+$/, ''),
    };
  }

  /**
   * Verifies the Azure backend is usable: credentials resolve and the container
   * exists, creating it if missing. Throws with a clear message on failure.
   *
   * @returns Resolves when the container is verified or created.
   */
  async verifyUsable(): Promise<void> {
    try {
      const containerClient = this.blobServiceClient.getContainerClient(this.bucketOrContainerName);
      await containerClient.createIfNotExists();
    } catch (err) {
      throw new Error(
        `Azure container "${this.bucketOrContainerName}" is inaccessible: ${errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  /**
   * Configures Azure container CORS rules for browser uploads. Best-effort:
   * failures are logged as warnings and never abort startup.
   */
  async configureCors(): Promise<void> {
    const corsOrigins = resolveStorageCorsOrigins();
    if (corsOrigins.length === 0) return;
    try {
      await this.blobServiceClient.setProperties({
        cors: [
          {
            allowedOrigins: corsOrigins.join(','),
            allowedMethods: 'GET,HEAD,PUT,OPTIONS',
            allowedHeaders: '*',
            exposedHeaders: '*',
            maxAgeInSeconds: 3600,
          },
        ],
      });
    } catch (err) {
      logger.warn({ error: errorMessage(err) }, 'Azure CORS init notice');
    }
  }

  /**
   * Generates a Shared Access Signature (SAS) PUT URL for uploading attachments to Azure Blob Storage.
   *
   * @param key - Destination blob key in container.
   * @param contentType - MIME type of the file.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Object with uploadUrl and required Azure headers.
   */
  async getPresignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds = 3600
  ): Promise<StoragePresignedUploadResult> {
    const containerClient = this.blobServiceClient.getContainerClient(this.bucketOrContainerName);
    const blockBlobClient = containerClient.getBlockBlobClient(key);

    const sharedKeyCredential = new StorageSharedKeyCredential(this.accountName, this.accountKey);
    const startsOn = new Date();
    const expiresOn = new Date(startsOn.getTime() + expiresInSeconds * 1000);

    const sasQuery = generateBlobSASQueryParameters(
      {
        containerName: this.bucketOrContainerName,
        blobName: key,
        permissions: BlobSASPermissions.parse('cw'), // create & write
        startsOn,
        expiresOn,
        contentType,
      },
      sharedKeyCredential
    ).toString();

    const uploadUrl = `${blockBlobClient.url}?${sasQuery}`;

    // Azure direct PUT requires 'x-ms-blob-type: BlockBlob'
    return {
      uploadUrl,
      headers: {
        'x-ms-blob-type': 'BlockBlob',
      },
    };
  }

  /**
   * Generates a Shared Access Signature (SAS) GET URL for downloading attachments from Azure Blob Storage.
   *
   * @param key - Blob key in container.
   * @param expiresInSeconds - Expiration time in seconds (default: 3600).
   * @returns Presigned SAS download URL.
   */
  async getPresignedDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
    const containerClient = this.blobServiceClient.getContainerClient(this.bucketOrContainerName);
    const blobClient = containerClient.getBlobClient(key);

    const sharedKeyCredential = new StorageSharedKeyCredential(this.accountName, this.accountKey);
    const startsOn = new Date();
    const expiresOn = new Date(startsOn.getTime() + expiresInSeconds * 1000);

    const sasQuery = generateBlobSASQueryParameters(
      {
        containerName: this.bucketOrContainerName,
        blobName: key,
        permissions: BlobSASPermissions.parse('r'), // read
        startsOn,
        expiresOn,
      },
      sharedKeyCredential
    ).toString();

    return `${blobClient.url}?${sasQuery}`;
  }
}

/**
 * Storage factory based on STORAGE_PROVIDER environment variable.
 * Defaults to 's3' (AWS, MinIO, S3Mock, LocalStack, R2, etc.).
 *
 * @returns Configured BlobStorageProvider instance.
 */
export function createStorageProvider(): BlobStorageProvider {
  const providerType = (
    process.env.STORAGE_PROVIDER ||
    process.env.CLOUD_PROVIDER ||
    's3'
  ).toLowerCase();

  switch (providerType) {
    case 'gcp':
    case 'gcs':
    case 'google':
      return new GcpStorageProvider();
    case 'azure':
    case 'blob':
      return new AzureStorageProvider();
    case 's3':
    case 'aws':
    default:
      return new S3StorageProvider();
  }
}

export const storage = createStorageProvider();
export const BUCKET_NAME = storage.bucketOrContainerName;

/**
 * Convenience wrapper generating a presigned upload URL using the active cloud storage provider.
 *
 * @param key - Object / blob key.
 * @param contentType - MIME type of the file.
 * @param expiresIn - Expiration time in seconds (default: 3600).
 * @returns Object with uploadUrl and optional provider headers.
 */
export async function getPresignedUploadUrl(
  key: string,
  contentType: string,
  expiresIn = 3600
): Promise<StoragePresignedUploadResult> {
  return storage.getPresignedUploadUrl(key, contentType, expiresIn);
}

/**
 * Convenience wrapper generating a presigned download URL using the active cloud storage provider.
 *
 * @param key - Object / blob key.
 * @param expiresIn - Expiration time in seconds (default: 3600).
 * @returns Presigned download URL string.
 */
export async function getPresignedDownloadUrl(key: string, expiresIn = 3600): Promise<string> {
  return storage.getPresignedDownloadUrl(key, expiresIn);
}
