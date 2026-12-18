/**
 * Startup dependency checks for zen-server.
 *
 * Before the server binds a port, `runStartupChecks()` validates the required
 * configuration and verifies that the database and storage backends are
 * reachable and usable — and, in production, that at least one active API key
 * exists. Each check returns a `ServiceCheckResult`; the server aborts startup
 * with a clear per-service error when any check fails, instead of starting in a
 * broken state.
 */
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

/**
 * Masks credentials in a connection string so it can be safely logged.
 *
 * @param url - Connection string, e.g. a Postgres URL.
 * @returns Connection string with the password replaced by `***`.
 */
function maskConnectionString(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    // Malformed URLs can still embed credentials — mask them rather than logging raw.
    return url.replace(/\/\/[^/@]*@/, '//***@');
  }
}

/**
 * Races a promise against a timeout so startup checks never hang indefinitely.
 *
 * @param promise - Promise to race against the timeout.
 * @param ms - Timeout in milliseconds.
 * @param message - Error message used when the timeout wins.
 * @returns The resolved value of `promise`.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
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
 * Maps low-level connection errors to concise, user-facing messages.
 *
 * @param err - Unknown error value from a failed connection attempt.
 * @returns Short description suitable for console output.
 */
function describeConnectionError(err: unknown): string {
  const text = collectErrorText(err);
  if (/ECONNREFUSED|connection refused/i.test(text)) return 'connection refused';
  if (/ENOTFOUND|getaddrinfo/i.test(text)) return 'host not found (DNS lookup failed)';
  if (/ETIMEDOUT|timed out|timeout/i.test(text)) return 'connection timed out (no response)';
  if (/EHOSTUNREACH|ENETUNREACH|no route to host|network is unreachable/i.test(text)) {
    return 'host or network unreachable';
  }
  if (/ECONNRESET|socket hang up/i.test(text)) return 'connection reset by peer';
  if (/28P01|password authentication failed/i.test(text)) {
    return 'authentication failed (check database credentials)';
  }
  if (/3D000|database .* does not exist/i.test(text)) return 'database does not exist';
  return err instanceof Error ? err.message : String(err);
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
 * Verifies the configured database is reachable and answers a trivial query.
 *
 * @returns Check result for the database service.
 */
export async function checkDatabase(): Promise<ServiceCheckResult> {
  const target = maskConnectionString(connectionString);
  try {
    await withTimeout(sql`SELECT 1`, DB_QUERY_TIMEOUT_MS, 'database check timed out');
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
      sql`SELECT 1 FROM api_keys WHERE revoked = false LIMIT 1`,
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
    await withTimeout(
      storage.verifyUsable(),
      STORAGE_VERIFY_TIMEOUT_MS,
      'storage usability check timed out'
    );
    return { label: 'Storage', target, ok: true };
  } catch (err) {
    return { label: 'Storage', target, ok: false, error: describeConnectionError(err) };
  }
}

/**
 * Runs all startup checks: environment configuration first, then database and
 * storage concurrently, then (in production) API key availability.
 *
 * @returns One result per check that ran, in check order.
 */
export async function runStartupChecks(): Promise<ServiceCheckResult[]> {
  const configuration = checkConfiguration();
  if (!configuration.ok) return [configuration];

  const [database, storageCheck] = await Promise.all([checkDatabase(), checkStorage()]);
  const results: ServiceCheckResult[] = [database, storageCheck];

  if (database.ok && process.env.NODE_ENV === 'production') {
    const apiKeys = await checkApiKeys();
    if (!apiKeys.ok) results.push(apiKeys);
  }

  return results;
}
