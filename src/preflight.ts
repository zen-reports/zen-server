/**
 * Startup dependency checks for zen-server.
 *
 * Before the server binds a port, `runStartupChecks()` validates the required
 * configuration, verifies that the database and storage backends are reachable
 * and usable, confirms the log directory is writable when a file sink is set,
 * and — in production — that at least one active API key exists. Each check
 * returns a `ServiceCheckResult`; the server aborts startup
 * with a clear per-service error when any check fails, instead of starting in a
 * broken state.
 *
 * The database and storage checks retry transient connection failures a few
 * times with a short delay between attempts; permanent failures (bad
 * credentials, a missing database) fail immediately. Each attempt is bounded
 * by a timeout, and a database query is cancelled when its attempt times out.
 */
import fs from 'node:fs';

import { DATABASE_URL_REQUIRED } from './configMessages.js';
import { sql, connectionString } from './db/index.js';
import { storage } from './services/storage.js';

/**
 * Result of a single startup dependency check.
 */
export interface ServiceCheckResult {
  /** Display name of the service, e.g. "Database" or "Storage". */
  label: string;
  /** Human-readable target of the service, with credentials masked. */
  target: string;
  /** Whether the service is reachable and usable. */
  ok: boolean;
  /** Concise description of why the service is unavailable, when `ok` is false. */
  error?: string;
}

const STORAGE_VERIFY_TIMEOUT_MS = 10_000;
const DB_QUERY_TIMEOUT_MS = 10_000;
const MAX_CHECK_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

/**
 * Masks credentials in a connection string so it can be safely logged.
 *
 * @param url - Connection string, e.g. a Postgres URL.
 * @returns Connection string with the username and password replaced by `***`.
 */
export function maskConnectionString(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    // Malformed URLs can still embed credentials — mask them rather than logging raw.
    return url.replace(/\/\/[^/@]*@/, '//***@');
  }
}

/**
 * Retries a failing check up to `retries` times, waiting `delayMs` between
 * attempts. Permanent failures (e.g. bad credentials, missing database) stop
 * the loop immediately, since a later attempt cannot succeed.
 *
 * @param fn - Async operation to retry.
 * @param retries - Total number of attempts, including the first; clamped to at least 1.
 * @param delayMs - Delay between attempts.
 * @param errorMessage - Message prefix for the error thrown after the last attempt.
 * @returns The resolved value of `fn`.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  delayMs: number,
  errorMessage: string
): Promise<T> {
  const attempts = Math.max(1, retries);
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isTransientError(err)) break;
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  const detail = maskConnectionString(
    lastError instanceof Error ? lastError.message : String(lastError)
  );
  // The thrown message is masked; the cause is retained so classification can
  // walk the error chain, and it is never logged directly.
  throw new Error(`${errorMessage}: ${detail}`, { cause: lastError });
}

/**
 * Decides whether a failed check is worth retrying. Transient problems
 * (network errors, timeouts) may succeed on a later attempt; permanent
 * failures such as authentication errors or a missing database never do.
 *
 * @param err - Unknown error value from a failed attempt.
 * @returns Whether another attempt could plausibly succeed.
 */
export function isTransientError(err: unknown): boolean {
  return classifyConnectionError(err).transient;
}

/**
 * Runs an operation under a timeout so startup checks never hang
 * indefinitely. The operation receives an abort signal it can pass to a
 * cancellable backend (e.g. a database query); when the timeout wins, the
 * signal is aborted and the timeout error is thrown. Operations that ignore
 * the signal still time out, they are simply not cancelled.
 *
 * @param operation - Builds the promise to run, receiving an abort signal.
 * @param ms - Timeout in milliseconds.
 * @param message - Error message used when the timeout wins.
 * @returns The resolved value of the operation.
 */
export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
          controller.abort();
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Flattens an error chain (including `cause` and aggregate `errors`) into a single
 * string, so connection failures are recognized no matter how the driver wraps them.
 *
 * @param err - Unknown error value.
 * @returns Concatenated messages and codes from the error chain.
 */
function collectErrorText(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): void => {
    if (!value || depth > 6 || seen.has(value)) return;
    seen.add(value);
    if (typeof value === 'object') {
      const obj = value as {
        message?: unknown;
        code?: unknown;
        cause?: unknown;
        errors?: unknown;
      };
      if (typeof obj.message === 'string') parts.push(obj.message);
      if (typeof obj.code === 'string') parts.push(obj.code);
      if (Array.isArray(obj.errors)) obj.errors.forEach((child) => walk(child, depth + 1));
      walk(obj.cause, depth + 1);
    } else {
      parts.push(String(value));
    }
  };
  walk(err, 0);
  return parts.join(' | ');
}

/**
 * A single connection-error classification rule: the pattern that identifies
 * the error, the concise description shown to users, and whether retrying
 * could plausibly succeed.
 */
interface ConnectionErrorRule {
  pattern: RegExp;
  description: string;
  transient: boolean;
}

/**
 * Connection-error classification rules, checked in order; the first match
 * wins. Only authentication failures and a missing database are permanent —
 * everything else (including unrecognized errors) is treated as transient so
 * startup tolerates brief infrastructure flakiness.
 */
const CONNECTION_ERROR_RULES: ConnectionErrorRule[] = [
  {
    pattern: /ECONNREFUSED|connection refused/i,
    description: 'connection refused',
    transient: true,
  },
  {
    pattern: /ENOTFOUND|getaddrinfo/i,
    description: 'host not found (DNS lookup failed)',
    transient: true,
  },
  {
    pattern: /ETIMEDOUT|timed out|timeout/i,
    description: 'connection timed out (no response)',
    transient: true,
  },
  {
    pattern: /EHOSTUNREACH|ENETUNREACH|no route to host|network is unreachable/i,
    description: 'host or network unreachable',
    transient: true,
  },
  {
    pattern: /ECONNRESET|socket hang up/i,
    description: 'connection reset by peer',
    transient: true,
  },
  {
    pattern: /28P01|password authentication failed/i,
    description: 'authentication failed (check database credentials)',
    transient: false,
  },
  {
    pattern: /3D000|database .* does not exist/i,
    description: 'database does not exist',
    transient: false,
  },
];

/**
 * Classifies a connection error into a user-facing description and a
 * transience flag, so a single source of truth drives both the reported
 * message and the retry decision.
 *
 * @param err - Unknown error value from a failed connection attempt.
 * @returns The concise description and whether retrying could plausibly succeed.
 */
export function classifyConnectionError(err: unknown): { description: string; transient: boolean } {
  const text = collectErrorText(err);
  for (const { pattern, description, transient } of CONNECTION_ERROR_RULES) {
    if (pattern.test(text)) return { description, transient };
  }
  return { description: err instanceof Error ? err.message : String(err), transient: true };
}

/**
 * Maps low-level connection errors to concise, user-facing messages.
 *
 * @param err - Unknown error value from a failed connection attempt.
 * @returns Short description suitable for console output.
 */
export function describeConnectionError(err: unknown): string {
  return classifyConnectionError(err).description;
}

/**
 * Validates required environment configuration before any service is contacted.
 *
 * @returns Check result for the environment configuration.
 */
export function checkConfiguration(): ServiceCheckResult {
  const target = 'environment';
  if (!process.env.DATABASE_URL) {
    return { label: 'Configuration', target, ok: false, error: DATABASE_URL_REQUIRED };
  }
  const rawPort = process.env.PORT;
  if (rawPort !== undefined && rawPort !== '') {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        label: 'Configuration',
        target,
        ok: false,
        error: `PORT must be an integer between 1 and 65535 (got "${rawPort}").`,
      };
    }
  }
  return { label: 'Configuration', target, ok: true };
}

/**
 * Verifies the log directory is usable when `LOG_DIR` selects the file sink:
 * it can be created if missing and is writable. Returns `null` when `LOG_DIR`
 * is unset, since the stdout sink needs no directory.
 *
 * @returns Check result for the log directory, or `null` when no file sink is configured.
 */
export function checkLogDir(): ServiceCheckResult | null {
  const logDir = process.env.LOG_DIR?.trim();
  if (!logDir) return null;
  const target = logDir;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.accessSync(logDir, fs.constants.W_OK);
    return { label: 'Log directory', target, ok: true };
  } catch (err) {
    return {
      label: 'Log directory',
      target,
      ok: false,
      error: `LOG_DIR "${logDir}" is not writable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Verifies the configured database is reachable and answers a trivial query.
 *
 * @returns Check result for the database service.
 */
export async function checkDatabase(): Promise<ServiceCheckResult> {
  const target = maskConnectionString(connectionString);
  try {
    await withRetry(
      () =>
        withTimeout(
          (signal) => sql`SELECT 1`.signal(signal),
          DB_QUERY_TIMEOUT_MS,
          'database check timed out'
        ),
      MAX_CHECK_RETRIES,
      RETRY_DELAY_MS,
      'database connection failed'
    );
    return { label: 'Database', target, ok: true };
  } catch (err) {
    return { label: 'Database', target, ok: false, error: describeConnectionError(err) };
  }
}

/**
 * Verifies at least one active (non-revoked) API key exists. Only relevant in
 * production, where development keys are never seeded automatically.
 *
 * @returns Check result for API key availability.
 */
async function checkApiKeys(): Promise<ServiceCheckResult> {
  const target = 'api_keys table';
  try {
    const rows = await withTimeout(
      (signal) => sql`SELECT 1 FROM api_keys WHERE revoked = false LIMIT 1`.signal(signal),
      DB_QUERY_TIMEOUT_MS,
      'API key check timed out'
    );
    if (rows.length === 0) {
      return {
        label: 'API keys',
        target,
        ok: false,
        error:
          'No active API keys exist. Provision one with `zs tenant create` or `zs key create` before starting in production.',
      };
    }
    return { label: 'API keys', target, ok: true };
  } catch (err) {
    return { label: 'API keys', target, ok: false, error: describeConnectionError(err) };
  }
}

/**
 * Verifies the configured storage backend is usable: the endpoint responds,
 * credentials resolve, and the bucket/container exists (created if missing).
 *
 * @returns Check result for the storage service.
 */
export async function checkStorage(): Promise<ServiceCheckResult> {
  const endpoint = storage.getEndpointInfo();
  const bucket = storage.bucketOrContainerName;
  const target = `${storage.providerName} bucket "${bucket}" @ ${endpoint.display}`;
  try {
    await withRetry(
      () =>
        withTimeout(
          () => storage.verifyUsable(),
          STORAGE_VERIFY_TIMEOUT_MS,
          'storage usability check timed out'
        ),
      MAX_CHECK_RETRIES,
      RETRY_DELAY_MS,
      'storage usability check failed'
    );
    return { label: 'Storage', target, ok: true };
  } catch (err) {
    return { label: 'Storage', target, ok: false, error: describeConnectionError(err) };
  }
}

/**
 * Runs all startup checks: environment configuration first, then the log
 * directory (when `LOG_DIR` selects the file sink), database and storage
 * concurrently, then (in production) API key availability.
 *
 * @returns One result per check that ran, in check order.
 */
export async function runStartupChecks(): Promise<ServiceCheckResult[]> {
  const configuration = checkConfiguration();
  if (!configuration.ok) return [configuration];

  const logDir = checkLogDir();
  const [database, storageCheck] = await Promise.all([checkDatabase(), checkStorage()]);
  const results: ServiceCheckResult[] = [];
  if (logDir) results.push(logDir);
  results.push(database, storageCheck);

  if (database.ok && process.env.NODE_ENV === 'production') {
    const apiKeys = await checkApiKeys();
    if (!apiKeys.ok) results.push(apiKeys);
  }

  return results;
}
