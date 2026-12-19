/**
 * Unit tests for the storage providers in `storage.ts`.
 *
 * Covers the startup usability checks (`verifyUsable`) and the best-effort
 * CORS setup (`configureCors`) for the S3, GCS, and Azure Blob providers:
 * missing buckets are created, genuine failures throw descriptive errors,
 * and CORS failures only warn. Run with `npm test`.
 */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { BlobServiceClient } from '@azure/storage-blob';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Storage as GoogleCloudStorage } from '@google-cloud/storage';

import type { Logger } from 'pino';

/** Recorded logger calls, asserted by the CORS-failure tests below. */
const logCalls: Array<{ level: string; args: unknown[] }> = [];

/** Logger fake capturing every call so tests can assert on warnings without console mocking. */
const fakeLogger = {
  trace: (...args: unknown[]) => logCalls.push({ level: 'trace', args }),
  debug: (...args: unknown[]) => logCalls.push({ level: 'debug', args }),
  info: (...args: unknown[]) => logCalls.push({ level: 'info', args }),
  warn: (...args: unknown[]) => logCalls.push({ level: 'warn', args }),
  error: (...args: unknown[]) => logCalls.push({ level: 'error', args }),
  fatal: (...args: unknown[]) => logCalls.push({ level: 'fatal', args }),
} as unknown as Logger;

/** Finds a recorded logger call of the given level whose arguments match the pattern. */
function findLogCall(level: string, pattern: RegExp) {
  return logCalls.find(
    (call) => call.level === level && call.args.some((arg) => pattern.test(String(arg)))
  );
}

// Swap the real logger for the recording fake before storage.ts is imported.
mock.module('./logger.js', { namedExports: { logger: fakeLogger } });

const { AzureStorageProvider, GcpStorageProvider, S3StorageProvider } =
  await import('./storage.js');

const STORAGE_ENV_KEYS = [
  'S3_BUCKET',
  'S3_ENDPOINT',
  'AWS_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'GCS_BUCKET',
  'GCP_STORAGE_BUCKET',
  'GCP_PROJECT_ID',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'STORAGE_EMULATOR_HOST',
  'AZURE_STORAGE_CONTAINER',
  'AZURE_CONTAINER_NAME',
  'AZURE_STORAGE_ACCOUNT_NAME',
  'AZURE_STORAGE_ACCOUNT_KEY',
  'AZURE_STORAGE_CONNECTION_STRING',
  'STORAGE_CORS_ORIGINS',
  'NODE_ENV',
];

const savedEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of STORAGE_ENV_KEYS) savedEnv[key] = process.env[key];
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  for (const key of STORAGE_ENV_KEYS) delete process.env[key];
  logCalls.length = 0;
});

/** Builds an S3 client fake that records every command and delegates to `handler`. */
function fakeS3Client(handler: (command: unknown) => Promise<unknown>): {
  client: S3Client;
  commands: unknown[];
} {
  const commands: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      commands.push(command);
      return handler(command);
    },
  } as unknown as S3Client;
  return { client, commands };
}

interface FakeGcsBucket {
  exists(): Promise<[boolean]>;
  create(): Promise<unknown>;
  setCorsConfiguration(rules: unknown[]): Promise<unknown>;
}

/** Builds a Google Cloud Storage fake whose `bucket()` always returns `bucket`. */
function fakeGcsStorage(bucket: FakeGcsBucket): GoogleCloudStorage {
  return { bucket: () => bucket } as unknown as GoogleCloudStorage;
}

/** Builds an Azure Blob service fake with overridable container/CORS behavior. */
function fakeBlobServiceClient(
  overrides: {
    createIfNotExists?: () => Promise<unknown>;
    setProperties?: (props: unknown) => Promise<unknown>;
  } = {}
): BlobServiceClient {
  return {
    getContainerClient: () => ({
      createIfNotExists: overrides.createIfNotExists ?? (async () => {}),
    }),
    setProperties: overrides.setProperties ?? (async () => {}),
  } as unknown as BlobServiceClient;
}

describe('S3StorageProvider.verifyUsable', () => {
  it('resolves when the bucket exists', async () => {
    const { client, commands } = fakeS3Client(async () => ({}));
    await new S3StorageProvider(client).verifyUsable();
    assert.equal(commands.length, 1);
    assert.ok(commands[0] instanceof HeadBucketCommand);
  });

  it('creates the bucket when it is missing', async () => {
    const { client, commands } = fakeS3Client(async (command) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('Not Found'), { name: 'NotFound' });
      }
      return {};
    });
    await new S3StorageProvider(client).verifyUsable();
    assert.equal(commands.length, 2);
    assert.ok(commands[1] instanceof CreateBucketCommand);
  });

  it('treats a 404 status as a missing bucket', async () => {
    const { client, commands } = fakeS3Client(async (command) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('404'), { $metadata: { httpStatusCode: 404 } });
      }
      return {};
    });
    await new S3StorageProvider(client).verifyUsable();
    assert.ok(commands[1] instanceof CreateBucketCommand);
  });

  it('tolerates a creation race (bucket already owned by you)', async () => {
    const { client } = fakeS3Client(async (command) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('gone'), { name: 'NoSuchBucket' });
      }
      throw Object.assign(new Error('owned'), { name: 'BucketAlreadyOwnedByYou' });
    });
    await new S3StorageProvider(client).verifyUsable();
  });

  it('throws a descriptive error when the bucket is inaccessible', async () => {
    const cause = Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
    const { client } = fakeS3Client(async () => {
      throw cause;
    });
    await assert.rejects(new S3StorageProvider(client).verifyUsable(), (err: Error) => {
      assert.match(err.message, /S3 bucket "zen-reports" is inaccessible: Access Denied/);
      assert.equal(err.cause, cause);
      return true;
    });
  });

  it('throws when the bucket is missing and cannot be created', async () => {
    const { client } = fakeS3Client(async (command) => {
      if (command instanceof HeadBucketCommand) {
        throw Object.assign(new Error('gone'), { name: 'NotFound' });
      }
      throw new Error('AccessDenied');
    });
    await assert.rejects(
      new S3StorageProvider(client).verifyUsable(),
      /S3 bucket "zen-reports" is missing and could not be created: AccessDenied/
    );
  });

  it('uses the configured bucket name', async () => {
    process.env.S3_BUCKET = 'my-bucket';
    const { client, commands } = fakeS3Client(async () => ({}));
    await new S3StorageProvider(client).verifyUsable();
    const head = commands[0] as HeadBucketCommand;
    assert.equal(head.input.Bucket, 'my-bucket');
  });
});

describe('S3StorageProvider.configureCors', () => {
  it('applies CORS rules from STORAGE_CORS_ORIGINS', async () => {
    process.env.STORAGE_CORS_ORIGINS = 'https://app.example.com, https://admin.example.com';
    const { client, commands } = fakeS3Client(async () => ({}));
    await new S3StorageProvider(client).configureCors();
    assert.equal(commands.length, 1);
    const put = commands[0] as PutBucketCorsCommand;
    assert.ok(put instanceof PutBucketCorsCommand);
    assert.deepEqual(put.input.CORSConfiguration?.CORSRules?.[0]?.AllowedOrigins, [
      'https://app.example.com',
      'https://admin.example.com',
    ]);
  });

  it('warns but does not throw when CORS setup fails', async () => {
    const { client } = fakeS3Client(async () => {
      throw new Error('forbidden');
    });
    await new S3StorageProvider(client).configureCors();
    assert.ok(findLogCall('warn', /S3 CORS init notice/));
  });

  it('skips CORS in production when no origins are configured', async () => {
    process.env.NODE_ENV = 'production';
    const { client, commands } = fakeS3Client(async () => ({}));
    await new S3StorageProvider(client).configureCors();
    assert.equal(commands.length, 0);
  });
});

describe('S3StorageProvider.getEndpointInfo', () => {
  it('resolves the endpoint from S3_ENDPOINT', () => {
    process.env.S3_ENDPOINT = 'http://127.0.0.1:4566/';
    const info = new S3StorageProvider().getEndpointInfo();
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.port, 4566);
    assert.equal(info.display, 'http://127.0.0.1:4566');
  });

  it('falls back to the AWS region endpoint', () => {
    const info = new S3StorageProvider().getEndpointInfo();
    assert.equal(info.host, 's3.us-east-1.amazonaws.com');
    assert.equal(info.port, 443);
  });
});

describe('GcpStorageProvider.verifyUsable (emulator)', () => {
  it('resolves when the emulator reports the bucket exists', async (t) => {
    process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:4443';
    const fetchMock = t.mock.method(
      globalThis,
      'fetch',
      async () => ({ status: 200, ok: true }) as Response
    );
    await new GcpStorageProvider().verifyUsable();
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(
      fetchMock.mock.calls[0].arguments[0],
      'http://127.0.0.1:4443/storage/v1/b/zen-reports'
    );
  });

  it('creates the bucket when the emulator reports 404', async (t) => {
    process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:4443';
    const fetchMock = t.mock.method(
      globalThis,
      'fetch',
      async (_url: unknown, init?: { method?: string }) =>
        init?.method === 'POST' ? { status: 200, ok: true } : { status: 404, ok: false }
    );
    await new GcpStorageProvider().verifyUsable();
    assert.equal(fetchMock.mock.callCount(), 2);
    const createCall = fetchMock.mock.calls[1];
    assert.match(String(createCall.arguments[0]), /\/storage\/v1\/b\?project=/);
    const init = createCall.arguments[1] as { method?: string; body?: string };
    assert.equal(init.method, 'POST');
    assert.match(String(init.body), /"name":"zen-reports"/);
  });

  it('throws when the emulator bucket cannot be created', async (t) => {
    process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:4443';
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: { method?: string }) =>
      init?.method === 'POST' ? { status: 409, ok: false } : { status: 404, ok: false }
    );
    await assert.rejects(
      new GcpStorageProvider().verifyUsable(),
      /GCS emulator bucket "zen-reports" could not be created: HTTP 409/
    );
  });

  it('throws when the emulator is inaccessible', async (t) => {
    process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:4443';
    t.mock.method(globalThis, 'fetch', async () => ({ status: 500, ok: false }) as Response);
    await assert.rejects(
      new GcpStorageProvider().verifyUsable(),
      /GCS emulator bucket "zen-reports" is inaccessible: HTTP 500/
    );
  });
});

describe('GcpStorageProvider.verifyUsable (SDK)', () => {
  it('resolves when the bucket exists', async () => {
    let created = false;
    const storage = fakeGcsStorage({
      exists: async () => [true],
      create: async () => {
        created = true;
      },
      setCorsConfiguration: async () => {},
    });
    await new GcpStorageProvider(storage).verifyUsable();
    assert.equal(created, false);
  });

  it('creates the bucket when missing', async () => {
    let created = false;
    const storage = fakeGcsStorage({
      exists: async () => [false],
      create: async () => {
        created = true;
      },
      setCorsConfiguration: async () => {},
    });
    await new GcpStorageProvider(storage).verifyUsable();
    assert.equal(created, true);
  });

  it('throws when the bucket check fails', async () => {
    const cause = new Error('permission denied');
    const storage = fakeGcsStorage({
      exists: async () => {
        throw cause;
      },
      create: async () => {},
      setCorsConfiguration: async () => {},
    });
    await assert.rejects(new GcpStorageProvider(storage).verifyUsable(), (err: Error) => {
      assert.match(err.message, /GCS bucket "zen-reports" is inaccessible: permission denied/);
      assert.equal(err.cause, cause);
      return true;
    });
  });

  it('tolerates a creation race (409)', async () => {
    const storage = fakeGcsStorage({
      exists: async () => [false],
      create: async () => {
        throw Object.assign(new Error('conflict'), { code: 409 });
      },
      setCorsConfiguration: async () => {},
    });
    await new GcpStorageProvider(storage).verifyUsable();
  });

  it('tolerates a creation race ("already exists")', async () => {
    const storage = fakeGcsStorage({
      exists: async () => [false],
      create: async () => {
        throw new Error('Bucket already exists');
      },
      setCorsConfiguration: async () => {},
    });
    await new GcpStorageProvider(storage).verifyUsable();
  });

  it('throws when the bucket is missing and cannot be created', async () => {
    const storage = fakeGcsStorage({
      exists: async () => [false],
      create: async () => {
        throw new Error('quota exceeded');
      },
      setCorsConfiguration: async () => {},
    });
    await assert.rejects(
      new GcpStorageProvider(storage).verifyUsable(),
      /GCS bucket "zen-reports" is missing and could not be created: quota exceeded/
    );
  });
});

describe('GcpStorageProvider.configureCors', () => {
  it('applies the default origins outside production', async () => {
    const calls: unknown[][] = [];
    const storage = fakeGcsStorage({
      exists: async () => [true],
      create: async () => {},
      setCorsConfiguration: async (rules) => {
        calls.push(rules);
      },
    });
    await new GcpStorageProvider(storage).configureCors();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      {
        origin: ['*'],
        method: ['GET', 'HEAD', 'PUT'],
        responseHeader: ['Content-Type'],
        maxAgeSeconds: 3600,
      },
    ]);
  });

  it('skips CORS in production when no origins are configured', async () => {
    process.env.NODE_ENV = 'production';
    let called = false;
    const storage = fakeGcsStorage({
      exists: async () => [true],
      create: async () => {},
      setCorsConfiguration: async () => {
        called = true;
      },
    });
    await new GcpStorageProvider(storage).configureCors();
    assert.equal(called, false);
  });

  it('warns but does not throw when CORS setup fails', async () => {
    const storage = fakeGcsStorage({
      exists: async () => [true],
      create: async () => {},
      setCorsConfiguration: async () => {
        throw new Error('forbidden');
      },
    });
    await new GcpStorageProvider(storage).configureCors();
    assert.ok(findLogCall('warn', /GCS CORS init notice/));
  });
});

describe('GcpStorageProvider.getEndpointInfo', () => {
  it('resolves the emulator endpoint', () => {
    process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:4443/';
    const info = new GcpStorageProvider().getEndpointInfo();
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.port, 4443);
    assert.equal(info.display, 'http://127.0.0.1:4443');
  });
});

describe('AzureStorageProvider.verifyUsable', () => {
  it('resolves when the container is created', async () => {
    let created = false;
    const client = fakeBlobServiceClient({
      createIfNotExists: async () => {
        created = true;
      },
    });
    await new AzureStorageProvider(client).verifyUsable();
    assert.equal(created, true);
  });

  it('throws a descriptive error when the container check fails', async () => {
    const cause = new Error('authentication failed');
    const client = fakeBlobServiceClient({
      createIfNotExists: async () => {
        throw cause;
      },
    });
    await assert.rejects(new AzureStorageProvider(client).verifyUsable(), (err: Error) => {
      assert.match(
        err.message,
        /Azure container "zen-reports" is inaccessible: authentication failed/
      );
      assert.equal(err.cause, cause);
      return true;
    });
  });

  it('fails with a clear message when credentials are missing', async () => {
    // No connection string or account credentials in the environment.
    await assert.rejects(
      new AzureStorageProvider().verifyUsable(),
      /Azure Storage requires AZURE_STORAGE_CONNECTION_STRING or both/
    );
  });
});

describe('AzureStorageProvider.configureCors', () => {
  it('applies CORS rules to the service', async () => {
    const calls: unknown[] = [];
    const client = fakeBlobServiceClient({
      setProperties: async (props) => {
        calls.push(props);
      },
    });
    await new AzureStorageProvider(client).configureCors();
    assert.equal(calls.length, 1);
    const props = calls[0] as { cors: { allowedOrigins: string; allowedMethods: string }[] };
    assert.equal(props.cors[0].allowedOrigins, '*');
    assert.equal(props.cors[0].allowedMethods, 'GET,HEAD,PUT,OPTIONS');
  });

  it('warns but does not throw when CORS setup fails', async () => {
    const client = fakeBlobServiceClient({
      setProperties: async () => {
        throw new Error('forbidden');
      },
    });
    await new AzureStorageProvider(client).configureCors();
    assert.ok(findLogCall('warn', /Azure CORS init notice/));
  });

  it('skips CORS in production when no origins are configured', async () => {
    process.env.NODE_ENV = 'production';
    let called = false;
    const client = fakeBlobServiceClient({
      setProperties: async () => {
        called = true;
      },
    });
    await new AzureStorageProvider(client).configureCors();
    assert.equal(called, false);
  });
});

describe('AzureStorageProvider.getEndpointInfo', () => {
  it('resolves the BlobEndpoint from the connection string', () => {
    process.env.AZURE_STORAGE_CONNECTION_STRING =
      'BlobEndpoint=https://127.0.0.1:10000/devstoreaccount1;AccountName=devstoreaccount1';
    const info = new AzureStorageProvider().getEndpointInfo();
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.port, 10000);
    assert.equal(info.display, 'https://127.0.0.1:10000/devstoreaccount1');
  });

  it('falls back to the default account endpoint', () => {
    process.env.AZURE_STORAGE_ACCOUNT_NAME = 'devstoreaccount';
    const info = new AzureStorageProvider().getEndpointInfo();
    assert.equal(info.host, 'devstoreaccount.blob.core.windows.net');
    assert.equal(info.port, 443);
  });
});
