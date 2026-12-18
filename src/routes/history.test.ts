/**
 * Unit tests for the history route in `history.ts`.
 *
 * Mocks the database module so `GET /api/v1/history` can be exercised without a
 * real PostgreSQL instance. Verifies the aggregated payload shape, oldest-first
 * run ordering, and that every run carries its `project_id` for the client's
 * project switcher. Run with `npm test`.
 */
import { beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import type { Env } from '../types.js';

/** Queued results consumed by the fake `db.select` and `db.execute` calls, in call order. */
const dbState = {
  selectResults: [] as unknown[][],
  executeResults: [] as unknown[],
};

/** Builds a Promise-like Drizzle query builder that resolves to the queued result. */
function chainableQuery(result: unknown) {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.orderBy = () => query;
  query.groupBy = () => query;
  query.limit = () => query;
  query.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return query;
}

const fakeDb = {
  select: () => chainableQuery(dbState.selectResults.shift() ?? []),
  execute: () => Promise.resolve(dbState.executeResults.shift() ?? []),
};

mock.module('../db/index.js', {
  namedExports: {
    db: fakeDb,
    sql: Object.assign(() => {}, { end: async () => {} }),
    connectionString: '',
  },
});

const { historyRouter } = await import('./history.js');

/** Mounts the history router with tenant context middleware, bypassing real auth. */
/** Mounts the history router with tenant context middleware, bypassing real auth. */
function createApp(scopedProjectId: string | null = null): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('tenantId', 'default-tenant');
    c.set('scopedProjectId', scopedProjectId);
    await next();
  });
  app.route('/api/v1/history', historyRouter);
  return app;
}

/** Builds a fake `runs` row matching the columns selected by the history route. */
function makeRunRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    runName: 'Unit Tests Run #1',
    projectId: 'core-api',
    startedAt: new Date('2026-11-04T17:00:00.000Z'),
    endedAt: new Date('2026-11-04T17:01:30.000Z'),
    runDurationMs: 90000,
    runSequentialDurationMs: 80000,
    runTotal: 10,
    runPassed: 9,
    runFlaky: 0,
    runFailed: 1,
    runSkipped: 0,
    runTimedOut: 0,
    runInterrupted: 0,
    runWorkers: 2,
    runProjects: 1,
    stepAssertions: 5,
    stepActions: 3,
    stepNetwork: 1,
    stepHooks: 0,
    stepWaits: 2,
    stepOthers: 1,
    gitBranch: 'main',
    gitCommit: 'abc1234',
    gitCommitFull: 'abc1234def5678',
    runnerVersion: '1.65.0',
    runner: 'playwright',
    osName: 'Linux',
    executionEnvironment: 'ci',
    testEnvironment: 'staging',
    executorName: 'CI Bot',
    executorEmail: 'bot@example.com',
    ...overrides,
  };
}

describe('GET /api/v1/history', () => {
  beforeEach(() => {
    dbState.selectResults = [];
    dbState.executeResults = [];
  });

  it('includes projectId on every run and orders runs oldest-first', async () => {
    // The route receives runs newest-first from the database and reverses them.
    dbState.selectResults = [
      [
        makeRunRow({
          id: 'run-2',
          runName: 'Unit Tests Run #2',
          projectId: 'web-app',
          startedAt: new Date('2026-11-04T18:00:00.000Z'),
          endedAt: new Date('2026-11-04T18:01:00.000Z'),
        }),
        makeRunRow(),
      ],
      [{ runId: 'run-1', project: 'chromium', totalDuration: 5000 }],
      [{ runId: 'run-1', fileCount: 12 }],
    ];
    dbState.executeResults = [[], [], []];

    const res = await createApp().request('/api/v1/history?windowSize=10');
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      schemaVersion: number;
      windowSize: number;
      runs: Array<Record<string, unknown>>;
    };
    assert.equal(body.schemaVersion, 1);
    assert.equal(body.windowSize, 10);
    assert.equal(body.runs.length, 2);
    assert.equal(body.runs[0].run_id, 'run-1');
    assert.equal(body.runs[1].run_id, 'run-2');
    assert.equal(body.runs[0].project_id, 'core-api');
    assert.equal(body.runs[1].project_id, 'web-app');
    assert.equal(body.runs[0].run_files, 12);
    assert.deepEqual(body.runs[0].project_durations, { chromium: 5000 });
    assert.equal(body.runs[0].pass_rate, 90);
  });

  it('returns an empty runs list when no runs match', async () => {
    dbState.selectResults = [[]];

    const res = await createApp().request('/api/v1/history');
    assert.equal(res.status, 200);

    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body.runs, []);
    assert.deepEqual(body.flaky, []);
    assert.deepEqual(body.regressions, []);
    assert.deepEqual(body.slowest, []);
    assert.deepEqual(body.files, []);
    // The early return must not issue the aggregation queries.
    assert.equal(dbState.selectResults.length, 0);
    assert.equal(dbState.executeResults.length, 0);
  });

  it('maps slowest and regression summaries', async () => {
    dbState.selectResults = [[makeRunRow()], [], []];
    dbState.executeResults = [
      [],
      [],
      [
        {
          kind: 'slowest',
          title: 'slow test',
          file: 'slow.spec.ts',
          suite: 'suite',
          project: 'chromium',
          runs: 3,
          avg_duration_ms: 5000,
          max_duration_ms: 7000,
          last_duration_ms: 4000,
          last_run_at: '2026-11-04T17:00:00.000Z',
          last_run_status: 'passed',
        },
        {
          kind: 'regression',
          title: 'regressed test',
          file: 'regression.spec.ts',
          suite: 'suite',
          project: 'chromium',
          regressed_in: 'Unit Tests Run #2',
          regressed_at: '2026-11-04T18:00:00.000Z',
          last_run_at: '2026-11-04T18:00:00.000Z',
          last_status: 'failed',
        },
      ],
    ];

    const res = await createApp().request('/api/v1/history');
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      slowest: Array<Record<string, unknown>>;
      regressions: Array<Record<string, unknown>>;
    };
    assert.equal(body.slowest.length, 1);
    assert.equal(body.slowest[0].title, 'slow test');
    assert.equal(body.slowest[0].avg_duration_ms, 5000);
    assert.equal(body.regressions.length, 1);
    assert.equal(body.regressions[0].title, 'regressed test');
    assert.equal(body.regressions[0].last_status, 'failed');
  });

  it('handles runs with null optional fields and an empty total', async () => {
    dbState.selectResults = [
      [
        makeRunRow({
          runSequentialDurationMs: null,
          runWorkers: null,
          runProjects: null,
          gitBranch: null,
          gitCommit: null,
          gitCommitFull: null,
          runnerVersion: null,
          runner: null,
          osName: null,
          executionEnvironment: null,
          testEnvironment: null,
          executorName: null,
          executorEmail: null,
          runTotal: 0,
          runPassed: 0,
        }),
      ],
      [{ runId: 'run-1', project: '', totalDuration: 100 }],
      [],
    ];
    dbState.executeResults = [[], [], []];

    const res = await createApp().request('/api/v1/history');
    assert.equal(res.status, 200);

    const body = (await res.json()) as { runs: Array<Record<string, unknown>> };
    const run = body.runs[0];
    assert.equal(run.pass_rate, null);
    assert.equal(run.git_branch, undefined);
    assert.equal(run.runner, undefined);
    assert.equal(run.executor_email, undefined);
    assert.equal(run.run_workers, undefined);
    assert.equal(run.run_files, 0);
    assert.deepEqual(run.project_durations, { Default: 100 });
  });

  it('clamps windowSize to the supported range', async () => {
    dbState.selectResults = [[]];
    const zeroRes = await createApp().request('/api/v1/history?windowSize=0');
    assert.equal(((await zeroRes.json()) as { windowSize: number }).windowSize, 50);

    dbState.selectResults = [[]];
    const hugeRes = await createApp().request('/api/v1/history?windowSize=500');
    assert.equal(((await hugeRes.json()) as { windowSize: number }).windowSize, 200);
  });

  it('rejects project-scoped keys that request another project', async () => {
    const res = await createApp('core-api').request('/api/v1/history?projectId=web-app');
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'API key is not authorized for the requested projectId');
  });
});
