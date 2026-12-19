/**
 * Unit tests for the startup dependency checks in `preflight.ts`.
 *
 * Covers the logic that guards server startup: credential masking,
 * connection-error classification, the retry loop, the timeout/cancellation
 * wrapper, and environment configuration validation. Run with `npm test`.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DATABASE_URL_REQUIRED } from './configMessages.js';
import {
  checkConfiguration,
  checkLogDir,
  classifyConnectionError,
  describeConnectionError,
  isTransientError,
  maskConnectionString,
  withRetry,
  withTimeout,
} from './preflight.js';

describe('maskConnectionString', () => {
  it('masks both username and password', () => {
    const masked = maskConnectionString('postgres://user:pass@db.example.com:5432/zen');
    assert.equal(masked, 'postgres://***:***@db.example.com:5432/zen');
    assert.ok(!masked.includes('user'));
    assert.ok(!masked.includes('pass'));
  });

  it('masks a password-only connection string', () => {
    assert.equal(maskConnectionString('postgres://:pass@host/db'), 'postgres://:***@host/db');
  });

  it('masks a username-only connection string', () => {
    assert.equal(maskConnectionString('postgres://user@host/db'), 'postgres://***@host/db');
  });

  it('leaves credential-free connection strings intact', () => {
    assert.equal(maskConnectionString('postgres://host:5432/zen'), 'postgres://host:5432/zen');
  });

  it('masks credentials in malformed URLs instead of logging them raw', () => {
    // new URL() rejects strings without a scheme; the fallback must still mask.
    const masked = maskConnectionString('broken //user:pass@host/db');
    assert.equal(masked, 'broken //***@host/db');
    assert.ok(!masked.includes('pass'));
  });
});

describe('classifyConnectionError', () => {
  it('marks authentication failures as permanent', () => {
    for (const message of ['FATAL: 28P01', 'password authentication failed for user "zen"']) {
      assert.deepEqual(classifyConnectionError(new Error(message)), {
        description: 'authentication failed (check database credentials)',
        transient: false,
      });
    }
  });

  it('marks a missing database as permanent', () => {
    for (const message of ['FATAL: 3D000', 'database "zen_reporter" does not exist']) {
      assert.deepEqual(classifyConnectionError(new Error(message)), {
        description: 'database does not exist',
        transient: false,
      });
    }
  });

  it('marks network failures as transient', () => {
    const cases: [string, string][] = [
      ['connect ECONNREFUSED 127.0.0.1:5432', 'connection refused'],
      ['getaddrinfo ENOTFOUND db.example.com', 'host not found (DNS lookup failed)'],
      ['Connection timed out after 10000ms', 'connection timed out (no response)'],
      ['connect EHOSTUNREACH 10.0.0.5', 'host or network unreachable'],
      ['socket hang up', 'connection reset by peer'],
    ];
    for (const [message, description] of cases) {
      assert.deepEqual(classifyConnectionError(new Error(message)), {
        description,
        transient: true,
      });
    }
  });

  it('treats unrecognized errors as transient and reports their message', () => {
    assert.deepEqual(classifyConnectionError(new Error('something went wrong')), {
      description: 'something went wrong',
      transient: true,
    });
  });

  it('classifies bare strings', () => {
    assert.equal(classifyConnectionError('ECONNREFUSED').description, 'connection refused');
    assert.equal(isTransientError('ECONNREFUSED'), true);
  });

  it('walks the error chain to find the underlying cause', () => {
    const wrapped = new Error('startup query failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), {
        code: 'ECONNREFUSED',
      }),
    });
    assert.equal(classifyConnectionError(wrapped).description, 'connection refused');
  });

  it('walks aggregate errors', () => {
    const aggregate = new AggregateError([new Error('socket hang up')], 'multiple failures');
    assert.equal(classifyConnectionError(aggregate).description, 'connection reset by peer');
  });

  it('keeps isTransientError consistent with classification', () => {
    assert.equal(isTransientError(new Error('28P01')), false);
    assert.equal(isTransientError(new Error('3D000')), false);
    assert.equal(isTransientError(new Error('ECONNREFUSED')), true);
  });
});

describe('describeConnectionError', () => {
  it('returns the concise description for console output', () => {
    assert.equal(
      describeConnectionError(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
      'connection refused'
    );
    assert.equal(
      describeConnectionError(new Error('FATAL: 28P01 password authentication failed')),
      'authentication failed (check database credentials)'
    );
  });
});

describe('withRetry', () => {
  it('returns immediately when the operation succeeds', async () => {
    let calls = 0;
    const value = await withRetry(
      async () => {
        calls += 1;
        return 'ok';
      },
      3,
      1,
      'check failed'
    );
    assert.equal(value, 'ok');
    assert.equal(calls, 1);
  });

  it('retries transient failures and succeeds on a later attempt', async () => {
    let calls = 0;
    const value = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
        return 'recovered';
      },
      3,
      1,
      'check failed'
    );
    assert.equal(value, 'recovered');
    assert.equal(calls, 3);
  });

  it('gives up after the attempt limit and preserves the cause', async () => {
    const lastError = new Error('connect ECONNREFUSED 127.0.0.1:5432');
    let calls = 0;
    await assert.rejects(
      withRetry(
        async () => {
          calls += 1;
          throw lastError;
        },
        3,
        1,
        'database connection failed'
      ),
      (err: Error) => {
        assert.equal(calls, 3);
        assert.equal(
          err.message,
          'database connection failed: connect ECONNREFUSED 127.0.0.1:5432'
        );
        assert.equal(err.cause, lastError);
        return true;
      }
    );
  });

  it('stops immediately on permanent failures', async () => {
    let calls = 0;
    await assert.rejects(
      withRetry(
        async () => {
          calls += 1;
          throw new Error('FATAL: 28P01 password authentication failed for user "zen"');
        },
        3,
        1,
        'database connection failed'
      ),
      (err: Error) => {
        assert.equal(calls, 1);
        assert.match(err.message, /^database connection failed: /);
        return true;
      }
    );
  });

  it('clamps the attempt count to at least one', async () => {
    let calls = 0;
    await assert.rejects(
      withRetry(
        async () => {
          calls += 1;
          throw new Error('ECONNREFUSED');
        },
        0,
        1,
        'check failed'
      ),
      () => true
    );
    assert.equal(calls, 1);
  });

  it('waits between attempts', async () => {
    const delayMs = 30;
    const started = Date.now();
    await assert.rejects(
      withRetry(
        async () => {
          throw new Error('ECONNREFUSED');
        },
        3,
        delayMs,
        'check failed'
      ),
      () => true
    );
    assert.ok(Date.now() - started >= 2 * delayMs);
  });

  it('masks credentials in the thrown message while retaining the raw cause', async () => {
    const raw = new Error('postgres://user:pass@db.example.com:5432/zen');
    await assert.rejects(
      withRetry(
        async () => {
          throw raw;
        },
        1,
        1,
        'database connection failed'
      ),
      (err: Error) => {
        assert.equal(
          err.message,
          'database connection failed: postgres://***:***@db.example.com:5432/zen'
        );
        assert.equal(err.cause, raw);
        return true;
      }
    );
  });

  it('handles non-Error throw values', async () => {
    await assert.rejects(
      withRetry(
        async () => {
          throw 'plain failure';
        },
        1,
        1,
        'check failed'
      ),
      (err: Error) => {
        assert.equal(err.message, 'check failed: plain failure');
        assert.equal(err.cause, 'plain failure');
        return true;
      }
    );
  });
});

describe('withTimeout', () => {
  it('resolves with the operation result when it finishes in time', async () => {
    let receivedSignal: AbortSignal | undefined;
    const value = await withTimeout(
      (signal) => {
        receivedSignal = signal;
        return Promise.resolve(42);
      },
      100,
      'check timed out'
    );
    assert.equal(value, 42);
    assert.ok(receivedSignal instanceof AbortSignal);
    assert.equal(receivedSignal?.aborted, false);
  });

  it('rejects with the timeout message and aborts the signal when the deadline passes', async () => {
    let receivedSignal: AbortSignal | undefined;
    await assert.rejects(
      withTimeout(
        (signal) => {
          receivedSignal = signal;
          return new Promise<void>(() => {}); // never settles
        },
        20,
        'database check timed out'
      ),
      (err: Error) => {
        assert.equal(err.message, 'database check timed out');
        return true;
      }
    );
    assert.equal(receivedSignal?.aborted, true);
  });

  it('lets the timeout message win over an operation that rejects on abort', async () => {
    await assert.rejects(
      withTimeout(
        (signal) =>
          new Promise<void>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('query aborted')));
          }),
        20,
        'database check timed out'
      ),
      (err: Error) => {
        assert.equal(err.message, 'database check timed out');
        return true;
      }
    );
  });
});

describe('checkConfiguration', () => {
  const savedEnv: Record<string, string | undefined> = {};

  before(() => {
    for (const key of ['DATABASE_URL', 'PORT']) savedEnv[key] = process.env[key];
  });

  after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    delete process.env.DATABASE_URL;
    delete process.env.PORT;
  });

  it('fails when DATABASE_URL is missing', () => {
    const result = checkConfiguration();
    assert.equal(result.ok, false);
    assert.equal(result.label, 'Configuration');
    assert.equal(result.error, DATABASE_URL_REQUIRED);
  });

  it('passes when DATABASE_URL is set and PORT is unset or empty', () => {
    process.env.DATABASE_URL = 'postgres://user:pass@host:5432/zen';
    assert.equal(checkConfiguration().ok, true);
    process.env.PORT = '';
    assert.equal(checkConfiguration().ok, true);
  });

  it('accepts valid ports', () => {
    process.env.DATABASE_URL = 'postgres://user:pass@host:5432/zen';
    for (const port of ['1', '5432', '65535']) {
      process.env.PORT = port;
      assert.equal(checkConfiguration().ok, true, `PORT=${port} should be valid`);
    }
  });

  it('rejects invalid ports with a message naming the value', () => {
    process.env.DATABASE_URL = 'postgres://user:pass@host:5432/zen';
    for (const port of ['0', '65536', '-1', 'abc', '1.5', '80abc']) {
      process.env.PORT = port;
      const result = checkConfiguration();
      assert.equal(result.ok, false, `PORT=${port} should be invalid`);
      assert.equal(result.error, `PORT must be an integer between 1 and 65535 (got "${port}").`);
    }
  });
});

describe('checkLogDir', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tempDir = '';

  before(async () => {
    savedEnv.LOG_DIR = process.env.LOG_DIR;
    tempDir = await mkdtemp(join(tmpdir(), 'zen-server-preflight-'));
  });

  after(async () => {
    if (savedEnv.LOG_DIR === undefined) delete process.env.LOG_DIR;
    else process.env.LOG_DIR = savedEnv.LOG_DIR;
    await rm(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    delete process.env.LOG_DIR;
  });

  it('returns null when LOG_DIR is unset or blank', () => {
    assert.equal(checkLogDir(), null);
    process.env.LOG_DIR = '   ';
    assert.equal(checkLogDir(), null);
  });

  it('creates a missing log directory and reports it usable', () => {
    const logDir = join(tempDir, 'nested', 'logs');
    process.env.LOG_DIR = logDir;
    const result = checkLogDir();
    assert.equal(result?.ok, true);
    assert.equal(result?.label, 'Log directory');
    assert.ok(existsSync(logDir));
  });

  it('reports an existing writable directory as usable', () => {
    process.env.LOG_DIR = tempDir;
    assert.equal(checkLogDir()?.ok, true);
  });

  it('fails when the log directory path is occupied by a file', async () => {
    const filePath = join(tempDir, 'not-a-dir.txt');
    await writeFile(filePath, 'x');
    process.env.LOG_DIR = filePath;
    const result = checkLogDir();
    assert.equal(result?.ok, false);
    assert.match(result?.error ?? '', /not writable/);
  });
});
