/**
 * Unit tests for the runs routes in `runs.ts`.
 *
 * Mocks the database module so `POST /api/v1/runs`, `GET /api/v1/runs`, and
 * `GET /api/v1/runs/:runId` can be exercised without a live PostgreSQL instance.
 * Verifies validation, normalization, and storage of `configWarnings`,
 * `systemNotices`, and structured attachment `notices`, plus exclusion of
 * `notices` from paginated list queries.
 */
import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import type { Env } from '../types.js';

const dbState = {
  insertedRunValues: null as Record<string, unknown> | null,
  findManyArgs: null as Record<string, unknown> | null,
  findManyResult: [] as Record<string, unknown>[],
  findFirstResult: null as Record<string, unknown> | null,
  countResult: [{ count: 0 }],
};

/**
 * Builds a minimal fake Drizzle transaction handle for route unit tests.
 *
 * @returns Fake transaction object capturing inserted run values.
 */
function createTx() {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [],
          }),
        }),
      }),
    }),
    execute: async () => [],
    insert: () => ({
      values: (values: unknown) => {
        if (values && !Array.isArray(values)) {
          dbState.insertedRunValues = values as Record<string, unknown>;
        }
        return {
          onConflictDoUpdate: () => ({
            returning: async () => [{ id: 'run-1' }],
          }),
          onConflictDoNothing: async () => undefined,
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
        };
      },
    }),
    delete: () => ({
      where: async () => undefined,
    }),
  };
}

const fakeDb = {
  query: {
    runs: {
      findMany: async (args: Record<string, unknown>) => {
        dbState.findManyArgs = args;
        return dbState.findManyResult;
      },
      findFirst: async () => dbState.findFirstResult,
    },
    testCases: {
      findMany: async () => [],
    },
    attachments: {
      findMany: async () => [],
    },
  },
  select: () => ({
    from: () => ({
      where: async () => dbState.countResult,
    }),
  }),
  transaction: async <T>(fn: (tx: ReturnType<typeof createTx>) => Promise<T>) => fn(createTx()),
};

mock.module('../db/index.js', {
  exports: {
    db: fakeDb,
    sql: Object.assign(() => {}, { end: async () => {} }),
    connectionString: '',
  },
});

mock.module('../services/storage.js', {
  exports: {
    BUCKET_NAME: 'test-bucket',
    getPresignedDownloadUrl: async () => 'https://example.test/download',
    getPresignedUploadUrl: async () => ({ uploadUrl: 'https://example.test/upload', headers: {} }),
  },
});

const { runsRouter } = await import('./runs.js');

/**
 * Mounts the runs router with tenant context middleware, bypassing real auth.
 *
 * @param scopedProjectId - Optional project scope bound to the simulated API key.
 * @returns Configured Hono app instance.
 */
function createApp(scopedProjectId: string | null = null): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('tenantId', 'default-tenant');
    c.set('scopedProjectId', scopedProjectId);
    await next();
  });
  app.route('/api/v1/runs', runsRouter);
  return app;
}

/**
 * Builds a minimal valid `POST /api/v1/runs` request payload.
 *
 * @param overrides - Fields to merge on top of the baseline payload.
 * @returns Complete request body object.
 */
function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    runId: 'run-1',
    runName: 'Run #1',
    projectId: 'proj-1',
    projectName: 'Project 1',
    startedAt: '2026-12-01T10:00:00.000Z',
    endedAt: '2026-12-01T10:01:00.000Z',
    ...overrides,
  };
}

describe('runsRouter notices', () => {
  beforeEach(() => {
    dbState.insertedRunValues = null;
    dbState.findManyArgs = null;
    dbState.findManyResult = [];
    dbState.findFirstResult = null;
    dbState.countResult = [{ count: 0 }];
  });

  it('stores trimmed configWarnings, systemNotices, and structured notices (including future category strings)', async () => {
    const app = createApp();
    const res = await app.request('/api/v1/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        basePayload({
          configWarnings: ['  Unknown key "foo"  ', '   '],
          systemNotices: ['  info:Maintenance complete  '],
          notices: [
            {
              severity: 'warning',
              category: ' size-limit ',
              reason: ' 500 MiB exceeds limit ',
              attachment: {
                name: ' trace.zip ',
                sizeBytes: 524288000,
                testFile: ' a.spec.ts ',
                testTitle: ' captures trace ',
                project: ' chromium ',
                testId: ' run-1::chromium::a.spec.ts::captures trace ',
              },
            },
            {
              severity: 'error',
              category: 'future-category',
              reason: 'server rejected',
              attachment: { name: 'shot.png' },
            },
          ],
        })
      ),
    });

    assert.equal(res.status, 201);
    assert.deepEqual(dbState.insertedRunValues?.configWarnings, ['Unknown key "foo"']);
    assert.deepEqual(dbState.insertedRunValues?.systemNotices, ['info:Maintenance complete']);
    assert.deepEqual(dbState.insertedRunValues?.notices, [
      {
        severity: 'warning',
        category: 'size-limit',
        reason: '500 MiB exceeds limit',
        attachment: {
          name: 'trace.zip',
          sizeBytes: 524288000,
          testFile: 'a.spec.ts',
          testTitle: 'captures trace',
          project: 'chromium',
          testId: 'run-1::chromium::a.spec.ts::captures trace',
        },
      },
      {
        severity: 'error',
        category: 'future-category',
        reason: 'server rejected',
        attachment: { name: 'shot.png' },
      },
    ]);
  });

  it('stores null when notice arrays are absent or empty', async () => {
    const app = createApp();
    const res = await app.request('/api/v1/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        basePayload({
          configWarnings: [],
          systemNotices: [],
          notices: [],
        })
      ),
    });

    assert.equal(res.status, 201);
    assert.equal(dbState.insertedRunValues?.configWarnings, null);
    assert.equal(dbState.insertedRunValues?.systemNotices, null);
    assert.equal(dbState.insertedRunValues?.notices, null);
  });

  it('returns 400 on non-array or malformed notices, configWarnings, and systemNotices', async () => {
    const app = createApp();
    const invalidPayloads = [
      { notices: 'not-an-array' },
      { notices: [null] },
      {
        notices: [
          { severity: 'info', category: 'size-limit', reason: 'r', attachment: { name: 'a' } },
        ],
      },
      {
        notices: [{ severity: 'warning', category: '   ', reason: 'r', attachment: { name: 'a' } }],
      },
      {
        notices: [
          { severity: 'error', category: 'upload-failed', reason: '', attachment: { name: 'a' } },
        ],
      },
      {
        notices: [{ severity: 'error', category: 'upload-failed', reason: 'r', attachment: null }],
      },
      {
        notices: [
          { severity: 'error', category: 'upload-failed', reason: 'r', attachment: { name: ' ' } },
        ],
      },
      { configWarnings: 'not-an-array' },
      { configWarnings: [123] },
      { configWarnings: ['x'.repeat(1001)] },
      { configWarnings: Array.from({ length: 101 }, () => 'warn') },
      { systemNotices: { bad: true } },
      { systemNotices: ['ok', 42] },
      {
        notices: [
          {
            severity: 'warning',
            category: 'size-limit',
            reason: 'r',
            attachment: { name: 'a.zip', sizeBytes: 12.5 },
          },
        ],
      },
      {
        notices: [
          {
            severity: 'warning',
            category: 'size-limit',
            reason: 'r',
            attachment: { name: 'a.zip', sizeBytes: -1 },
          },
        ],
      },
      {
        notices: [
          {
            severity: 'warning',
            category: 'size-limit',
            reason: 'r'.repeat(1001),
            attachment: { name: 'a.zip' },
          },
        ],
      },
      {
        notices: Array.from({ length: 1001 }, () => ({
          severity: 'warning',
          category: 'size-limit',
          reason: 'r',
          attachment: { name: 'a.zip' },
        })),
      },
    ];

    for (const bad of invalidPayloads) {
      const res = await app.request('/api/v1/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(basePayload(bad)),
      });
      assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(bad)}`);
    }
  });

  it('excludes notices on GET /api/v1/runs and returns all channels on GET /api/v1/runs/:runId', async () => {
    const app = createApp();
    dbState.findManyResult = [{ id: 'run-1', projectId: 'proj-1' }];
    dbState.countResult = [{ count: 1 }];

    const listRes = await app.request('/api/v1/runs');
    assert.equal(listRes.status, 200);
    assert.deepEqual(dbState.findManyArgs?.columns, { notices: false });

    const storedNotices = [
      {
        severity: 'error',
        category: 'upload-timeout',
        reason: 'upload timed out after 300s',
        attachment: { name: 'trace.zip' },
      },
    ];
    dbState.findFirstResult = {
      id: 'run-1',
      projectId: 'proj-1',
      configWarnings: ['warn'],
      systemNotices: ['sys'],
      notices: storedNotices,
    };

    const detailRes = await app.request('/api/v1/runs/run-1');
    assert.equal(detailRes.status, 200);
    const body = (await detailRes.json()) as { run: Record<string, unknown> };
    assert.deepEqual(body.run.configWarnings, ['warn']);
    assert.deepEqual(body.run.systemNotices, ['sys']);
    assert.deepEqual(body.run.notices, storedNotices);
  });
});
