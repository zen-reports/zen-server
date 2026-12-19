import crypto from 'node:crypto';
import type { Context, Next } from 'hono';
import { eq, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { apiKeys, runs, tenants } from '../db/schema.js';
import type { Env } from '../types.js';

/**
 * Generates a SHA-256 hash from a plaintext API key.
 *
 * @param key - Plaintext API key.
 * @returns Hex-encoded SHA-256 hash string.
 */
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * Ensures a default development tenant and API keys exist in non-production environments.
 *
 * Seeds:
 * - A project-scoped read/write key (`default-dev-key`, bound to `ZEN_DEV_PROJECT_ID || 'default-project'`).
 * - An org-wide read-only key (`default-dev-admin-key`) for testing multi-project admin views.
 *
 * @returns Tenant ID, default project ID, project-scoped API key, and org-wide read-only admin key.
 */
export async function ensureDefaultTenant(): Promise<{
  tenantId: string;
  projectId: string;
  apiKey: string;
  adminApiKey: string;
}> {
  // Never seed development credentials in production environment
  if (process.env.NODE_ENV === 'production') {
    return { tenantId: '', projectId: '', apiKey: '', adminApiKey: '' };
  }

  const defaultTenantId = 'default-tenant';
  const defaultProjectId = process.env.ZEN_DEV_PROJECT_ID || 'default-project';
  const rawKey = process.env.ZEN_DEV_API_KEY || 'zr_live_dev_api_key_12345';
  const rawAdminKey = process.env.ZEN_DEV_ADMIN_API_KEY || 'zr_live_dev_admin_key_12345';
  const hashed = hashApiKey(rawKey);
  const hashedAdmin = hashApiKey(rawAdminKey);

  const existingTenant = await db.query.tenants.findFirst({
    where: eq(tenants.id, defaultTenantId),
  });

  if (!existingTenant) {
    await db.insert(tenants).values({
      id: defaultTenantId,
      name: 'Default Organization',
    });
  }

  const existingKey = await db.query.apiKeys.findFirst({
    where: eq(apiKeys.keyHash, hashed),
  });

  if (!existingKey) {
    await db.insert(apiKeys).values({
      id: 'default-dev-key',
      tenantId: defaultTenantId,
      keyHash: hashed,
      name: 'Development Project Key',
      projectId: defaultProjectId,
      readOnly: false,
    });
  } else if (existingKey.projectId !== defaultProjectId) {
    await db
      .update(apiKeys)
      .set({ projectId: defaultProjectId, readOnly: false })
      .where(eq(apiKeys.id, existingKey.id));
  }

  const existingAdminKey = await db.query.apiKeys.findFirst({
    where: eq(apiKeys.keyHash, hashedAdmin),
  });

  if (!existingAdminKey) {
    await db.insert(apiKeys).values({
      id: 'default-dev-admin-key',
      tenantId: defaultTenantId,
      keyHash: hashedAdmin,
      name: 'Development Org Admin Key (Read-Only)',
      projectId: null,
      readOnly: true,
    });
  }

  return {
    tenantId: defaultTenantId,
    projectId: defaultProjectId,
    apiKey: rawKey,
    adminApiKey: rawAdminKey,
  };
}

/**
 * Authentication middleware resolving Tenant ID from Bearer token or X-API-Key header.
 *
 * @param c - Hono context object containing request information.
 * @param next - Hono next middleware function.
 * @returns Response object or passes control to next middleware.
 */
export async function authMiddleware(c: Context<Env>, next: Next) {
  const authHeader = c.req.header('Authorization') || c.req.header('X-API-Key');
  if (!authHeader) {
    return c.json(
      { error: 'Missing API key header (Authorization: Bearer <key> or X-API-Key)' },
      401
    );
  }

  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
  const keyHash = hashApiKey(token);

  const matchedKey = await db.query.apiKeys.findFirst({
    where: and(eq(apiKeys.keyHash, keyHash), eq(apiKeys.revoked, false)),
  });

  if (!matchedKey) {
    return c.json({ error: 'Invalid or revoked API key' }, 403);
  }

  if (
    matchedKey.readOnly &&
    c.req.method !== 'GET' &&
    c.req.method !== 'HEAD' &&
    c.req.method !== 'OPTIONS' &&
    !(c.req.method === 'POST' && c.req.path === '/api/v1/query')
  ) {
    return c.json({ error: 'API key is read-only' }, 403);
  }

  // Throttle lastUsedAt updates: only update if not updated within the last 5 minutes
  const now = new Date();
  const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);
  if (!matchedKey.lastUsedAt || matchedKey.lastUsedAt < fiveMinutesAgo) {
    db.update(apiKeys)
      .set({ lastUsedAt: now })
      .where(eq(apiKeys.id, matchedKey.id))
      .catch(() => {});
  }

  // Store tenant and optional project scope context
  c.set('tenantId', matchedKey.tenantId);
  c.set('scopedProjectId', matchedKey.projectId ?? null);
  await next();
}

/**
 * Resolves the effective `projectId` and optional environment filters for read queries (`GET /runs`, `GET /history`).
 *
 * - Project-scoped keys always filter by their bound `projectId` and return 403 if a different
 *   `projectId` is requested.
 * - Org-wide keys (`scopedProjectId === null`) optionally filter by `?projectId=`.
 * - Optional `?executionEnvironment=` and `?testEnvironment=` query params are parsed when non-empty.
 *
 * @param c - Hono context object containing tenant and optional project scope.
 * @returns Effective filter values, or an authorization error when a scoped key requests another project.
 */
export function resolveQueryProjectId(c: Context<Env>):
  | {
      ok: true;
      projectId?: string;
      executionEnvironment?: string;
      testEnvironment?: string;
    }
  | { ok: false; error: string } {
  const scopedProjectId = c.get('scopedProjectId');
  const requested = c.req.query('projectId')?.trim() || undefined;
  const executionEnvironment = c.req.query('executionEnvironment')?.trim() || undefined;
  const testEnvironment = c.req.query('testEnvironment')?.trim() || undefined;

  if (scopedProjectId) {
    if (requested && requested !== scopedProjectId) {
      return { ok: false, error: 'API key is not authorized for the requested projectId' };
    }
    return { ok: true, projectId: scopedProjectId, executionEnvironment, testEnvironment };
  }

  return { ok: true, projectId: requested, executionEnvironment, testEnvironment };
}

/**
 * Builds the Drizzle `WHERE` clause for querying `runs` with tenant, project, and environment filters.
 *
 * @param tenantId - Authenticated tenant ID.
 * @param filters - Resolved project and environment query filters.
 * @returns Combined Drizzle `and(...)` expression for `runs`.
 */
export function buildRunsWhere(
  tenantId: string,
  filters: {
    projectId?: string;
    executionEnvironment?: string;
    testEnvironment?: string;
  }
) {
  const conditions = [eq(runs.tenantId, tenantId)];
  if (filters.projectId) {
    conditions.push(eq(runs.projectId, filters.projectId));
  }
  if (filters.executionEnvironment) {
    conditions.push(eq(runs.executionEnvironment, filters.executionEnvironment));
  }
  if (filters.testEnvironment) {
    conditions.push(eq(runs.testEnvironment, filters.testEnvironment));
  }
  return and(...conditions);
}
