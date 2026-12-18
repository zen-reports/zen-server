/**
 * Unit tests for the auth service in `auth.ts`.
 *
 * Mocks the database module so key hashing, the authentication middleware,
 * development tenant seeding, and query project resolution can be exercised
 * without a real PostgreSQL instance. Run with `npm test`.
 */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import type { Env } from '../types.js';

/** Records every insert/update the service performs against the fake database. */
const dbState = {
  tenant: null as Record<string, unknown> | null,
  /** Results returned by successive `apiKeys.findFirst` lookups, in call order. */
  apiKeyResults: [] as Array<Record<string, unknown> | null>,
  inserted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
};

/** Builds a Promise-like query builder so chained calls are awaitable and catchable. */
function chainable(result?: unknown) {
  const query: Record<string, unknown> = {};
  query.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  query.catch = (reject: (reason: unknown) => unknown) => Promise.resolve(result).catch(reject);
  return query;
}

const fakeDb = {
  query: {
    tenants: { findFirst: async () => dbState.tenant },
    apiKeys: { findFirst: async () => dbState.apiKeyResults.shift() ?? null },
  },
  insert: () => ({
    values: (values: Record<string, unknown>) => {
      dbState.inserted.push(values);
      return chainable();
    },
  }),
  update: () => ({
    set: (values: Record<string, unknown>) => {
      dbState.updated.push(values);
      return { where: () => chainable() };
    },
  }),
};

mock.module('../db/index.js', {
  namedExports: {
    db: fakeDb,
    sql: Object.assign(() => {}, { end: async () => {} }),
    connectionString: '',
  },
});

const { authMiddleware, buildRunsWhere, ensureDefaultTenant, hashApiKey, resolveQueryProjectId } =
  await import('./auth.js');

const AUTH_ENV_KEYS = [
  'NODE_ENV',
  'ZEN_DEV_PROJECT_ID',
  'ZEN_DEV_API_KEY',
  'ZEN_DEV_ADMIN_API_KEY',
];

const savedEnv: Record<string, string | undefined> = {};

before(() => {
  for (const key of AUTH_ENV_KEYS) savedEnv[key] = process.env[key];
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  for (const key of AUTH_ENV_KEYS) delete process.env[key];
  dbState.tenant = null;
  dbState.apiKeyResults = [];
  dbState.inserted = [];
  dbState.updated = [];
});

/** Mounts the auth middleware with probe routes that echo the resolved context. */
function createAuthApp(): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', authMiddleware);
  app.get('/probe', (c) =>
    c.json({ tenantId: c.get('tenantId'), scopedProjectId: c.get('scopedProjectId') })
  );
  app.post('/probe', (c) => c.json({ ok: true }));
  return app;
}

/** Mounts a probe route that returns the result of `resolveQueryProjectId`. */
function createProbeApp(scopedProjectId: string | null): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('tenantId', 'default-tenant');
    c.set('scopedProjectId', scopedProjectId);
    await next();
  });
  app.get('/probe', (c) => c.json(resolveQueryProjectId(c)));
  return app;
}

describe('hashApiKey', () => {
  it('returns the SHA-256 hex digest of the key', () => {
    assert.equal(
      hashApiKey(''),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
    assert.equal(hashApiKey('zr_live_test'), hashApiKey('zr_live_test'));
  });
});

describe('authMiddleware', () => {
  it('rejects requests without an API key header', async () => {
    const res = await createAuthApp().request('/probe');
    assert.equal(res.status, 401);
  });

  it('rejects unknown API keys', async () => {
    dbState.apiKeyResults = [null];
    const res = await createAuthApp().request('/probe', {
      headers: { Authorization: 'Bearer unknown-key' },
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'Invalid or revoked API key');
  });

  it('accepts a valid org-wide key and skips throttled usage updates', async () => {
    dbState.apiKeyResults = [
      {
        id: 'k1',
        tenantId: 't1',
        projectId: null,
        readOnly: false,
        lastUsedAt: new Date(),
      },
    ];
    const res = await createAuthApp().request('/probe', {
      headers: { Authorization: 'Bearer zr_live_test' },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tenantId: string; scopedProjectId: null };
    assert.equal(body.tenantId, 't1');
    assert.equal(body.scopedProjectId, null);
    assert.equal(dbState.updated.length, 0);
  });

  it('records usage for keys with a missing lastUsedAt', async () => {
    dbState.apiKeyResults = [
      {
        id: 'k2',
        tenantId: 't1',
        projectId: 'p1',
        readOnly: false,
        lastUsedAt: null,
      },
    ];
    const res = await createAuthApp().request('/probe', {
      headers: { 'X-API-Key': 'zr_live_test' },
    });
    assert.equal(res.status, 200);
    assert.equal(dbState.updated.length, 1);
    assert.ok(dbState.updated[0].lastUsedAt instanceof Date);
    const body = (await res.json()) as { scopedProjectId: string };
    assert.equal(body.scopedProjectId, 'p1');
  });

  it('blocks write methods for read-only keys', async () => {
    dbState.apiKeyResults = [
      {
        id: 'k3',
        tenantId: 't1',
        projectId: null,
        readOnly: true,
        lastUsedAt: new Date(),
      },
    ];
    const res = await createAuthApp().request('/probe', {
      method: 'POST',
      headers: { Authorization: 'Bearer zr_live_test' },
    });
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'API key is read-only');
  });

  it('allows reads for read-only keys', async () => {
    dbState.apiKeyResults = [
      {
        id: 'k4',
        tenantId: 't1',
        projectId: null,
        readOnly: true,
        lastUsedAt: new Date(),
      },
    ];
    const res = await createAuthApp().request('/probe', {
      headers: { Authorization: 'Bearer zr_live_test' },
    });
    assert.equal(res.status, 200);
  });
});

describe('ensureDefaultTenant', () => {
  it('returns empty credentials in production', async () => {
    process.env.NODE_ENV = 'production';
    const result = await ensureDefaultTenant();
    assert.deepEqual(result, { tenantId: '', projectId: '', apiKey: '', adminApiKey: '' });
    assert.equal(dbState.inserted.length, 0);
  });

  it('seeds the tenant and both API keys when missing', async () => {
    process.env.ZEN_DEV_PROJECT_ID = 'dev-project';
    dbState.apiKeyResults = [null, null];
    const result = await ensureDefaultTenant();
    assert.equal(result.tenantId, 'default-tenant');
    assert.equal(result.projectId, 'dev-project');
    assert.equal(result.apiKey, 'zr_live_dev_api_key_12345');
    assert.equal(result.adminApiKey, 'zr_live_dev_admin_key_12345');
    assert.equal(dbState.inserted.length, 3);
    assert.equal(dbState.inserted[0].id, 'default-tenant');
    assert.equal(dbState.inserted[1].id, 'default-dev-key');
    assert.equal(dbState.inserted[2].id, 'default-dev-admin-key');
    assert.equal(dbState.updated.length, 0);
  });

  it('inserts the admin key when only the dev key exists', async () => {
    dbState.tenant = { id: 'default-tenant' };
    dbState.apiKeyResults = [
      { id: 'default-dev-key', projectId: 'dev-project', readOnly: false },
      null,
    ];
    process.env.ZEN_DEV_PROJECT_ID = 'dev-project';
    const result = await ensureDefaultTenant();
    assert.equal(result.projectId, 'dev-project');
    assert.equal(dbState.inserted.length, 1);
    assert.equal(dbState.inserted[0].id, 'default-dev-admin-key');
    assert.equal(dbState.updated.length, 0);
  });

  it('leaves an existing matching key untouched', async () => {
    dbState.tenant = { id: 'default-tenant' };
    dbState.apiKeyResults = [
      { id: 'default-dev-key', projectId: 'dev-project', readOnly: false },
      { id: 'default-dev-admin-key', projectId: null, readOnly: true },
    ];
    process.env.ZEN_DEV_PROJECT_ID = 'dev-project';
    const result = await ensureDefaultTenant();
    assert.equal(result.projectId, 'dev-project');
    assert.equal(dbState.inserted.length, 0);
    assert.equal(dbState.updated.length, 0);
  });

  it('rebinds an existing key when the configured project changed', async () => {
    dbState.tenant = { id: 'default-tenant' };
    dbState.apiKeyResults = [
      { id: 'default-dev-key', projectId: 'old-project', readOnly: false },
      { id: 'default-dev-admin-key', projectId: null, readOnly: true },
    ];
    process.env.ZEN_DEV_PROJECT_ID = 'new-project';
    const result = await ensureDefaultTenant();
    assert.equal(result.projectId, 'new-project');
    assert.equal(dbState.inserted.length, 0);
    assert.equal(dbState.updated.length, 1);
    assert.deepEqual(dbState.updated[0], { projectId: 'new-project', readOnly: false });
  });
});

describe('resolveQueryProjectId', () => {
  it('passes org-wide queries through unfiltered', async () => {
    const res = await createProbeApp(null).request('/probe');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.projectId, undefined);
  });

  it('trims and applies an org-wide projectId filter', async () => {
    const res = await createProbeApp(null).request('/probe?projectId=%20core-api%20');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.projectId, 'core-api');
  });

  it('parses environment filters', async () => {
    const res = await createProbeApp(null).request(
      '/probe?executionEnvironment=ci&testEnvironment=staging'
    );
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.executionEnvironment, 'ci');
    assert.equal(body.testEnvironment, 'staging');
  });

  it('forces a project-scoped key onto its bound project', async () => {
    const res = await createProbeApp('core-api').request('/probe');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.projectId, 'core-api');
  });

  it('rejects a project-scoped key that requests another project', async () => {
    const res = await createProbeApp('core-api').request('/probe?projectId=web-app');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(body.error, 'API key is not authorized for the requested projectId');
  });

  it('accepts a project-scoped key requesting its own project', async () => {
    const res = await createProbeApp('core-api').request('/probe?projectId=core-api');
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.projectId, 'core-api');
  });
});

describe('buildRunsWhere', () => {
  it('builds a condition for each provided filter', () => {
    assert.ok(buildRunsWhere('tenant-1', {}));
    assert.ok(
      buildRunsWhere('tenant-1', {
        projectId: 'core-api',
        executionEnvironment: 'ci',
        testEnvironment: 'staging',
      })
    );
  });
});
