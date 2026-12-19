import { describe, it, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Env } from '../types.js';

const mockTxUnsafeCalls: Array<{ query: string; params?: unknown[] }> = [];
let mockTxResult: unknown[] & { columns?: Array<{ name: string }> } = [];
let mockTxError: (Error & { code?: string }) | null = null;
let mockBeginMode: string | undefined;

await mock.module('../db/index.js', {
  exports: {
    sql: {
      begin: async (
        mode: string,
        fn: (tx: {
          unsafe: (q: string, params?: unknown[]) => Promise<unknown>;
        }) => Promise<unknown>
      ) => {
        mockBeginMode = mode;
        const tx = {
          unsafe: async (q: string, params?: unknown[]) => {
            mockTxUnsafeCalls.push({ query: q, params });
            if (mockTxError && !q.startsWith('SET LOCAL') && !q.startsWith('SELECT set_config')) {
              throw mockTxError;
            }
            return mockTxResult;
          },
        };
        return await fn(tx);
      },
    },
    db: {
      execute: async () => [],
    },
  },
});

const { queryRouter, validateReadOnlySql } = await import('./query.js');

function createApp(authenticated = true) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    if (!authenticated) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('tenantId', 'tenant-1');
    c.set('scopedProjectId', null);
    await next();
  });
  app.route('/api/v1/query', queryRouter);
  return app;
}

describe('validateReadOnlySql', () => {
  it('accepts valid SELECT and WITH statements', () => {
    assert.equal(validateReadOnlySql('SELECT * FROM runs'), 'SELECT * FROM runs');
    assert.equal(
      validateReadOnlySql('  WITH cte AS (SELECT 1 AS id) SELECT * FROM cte; '),
      'WITH cte AS (SELECT 1 AS id) SELECT * FROM cte'
    );
  });

  it('allows semicolons inside string literals, E-strings, quoted identifiers, and nested comments', () => {
    const q = `SELECT ';', E'a\\';b' AS esc, "col;name" FROM runs -- comment; here\n/* outer /* inner; */ still comment; */`;
    assert.equal(validateReadOnlySql(q), q);
  });

  it('rejects queries referencing restricted tables api_keys or tenants', () => {
    assert.throws(() => validateReadOnlySql('SELECT * FROM api_keys'), /not allowed/);
    assert.throws(() => validateReadOnlySql('SELECT * FROM "tenants"'), /not allowed/);
  });

  it('allows leading comments before SELECT or WITH', () => {
    const q = `-- header\n/* block */\nSELECT 1`;
    assert.equal(validateReadOnlySql(q), q);
  });

  it('rejects empty queries', () => {
    assert.throws(() => validateReadOnlySql('   '), /must not be empty/);
    assert.throws(() => validateReadOnlySql(';'), /must not be empty/);
  });

  it('rejects multi-statement queries', () => {
    assert.throws(() => validateReadOnlySql('SELECT 1; SELECT 2'), /Multi-statement/);
    assert.throws(() => validateReadOnlySql('SELECT 1; DROP TABLE runs'), /Multi-statement/);
  });

  it('rejects non-read-only statements', () => {
    for (const stmt of [
      'INSERT INTO runs (id) VALUES (1)',
      'UPDATE runs SET status = 1',
      'DELETE FROM runs',
      'DROP TABLE runs',
      'ALTER TABLE runs ADD COLUMN x INT',
      'TRUNCATE runs',
    ]) {
      assert.throws(() => validateReadOnlySql(stmt), /Only single SELECT or WITH/);
    }
  });
});

describe('POST /api/v1/query', () => {
  beforeEach(() => {
    mockTxUnsafeCalls.length = 0;
    mockTxResult = [];
    mockTxError = null;
    mockBeginMode = undefined;
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = createApp(false);
    const res = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT 1' }),
    });
    assert.equal(res.status, 401);
  });

  it('executes a valid SELECT query inside READ ONLY transaction with timeout', async () => {
    mockTxResult = [{ id: 'run-1', status: 'passed' }];
    const app = createApp();
    const res = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT id, status FROM runs' }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      columns: ['id', 'status'],
      rows: [{ id: 'run-1', status: 'passed' }],
      rowCount: 1,
      truncated: false,
    });
    assert.equal(mockBeginMode, 'READ ONLY');
    assert.equal(mockTxUnsafeCalls[0].query, "SET LOCAL statement_timeout = '5000'");
    assert.deepEqual(mockTxUnsafeCalls[1], {
      query: "SELECT set_config('app.tenant_id', $1, true)",
      params: ['tenant-1'],
    });
    assert.deepEqual(mockTxUnsafeCalls[2], {
      query: "SELECT set_config('app.project_id', $1, true)",
      params: [''],
    });
    assert.equal(
      mockTxUnsafeCalls[3].query,
      'SELECT * FROM (SELECT id, status FROM runs) AS _q LIMIT 101'
    );
  });

  it('truncates rows when result exceeds limit and clamps max limit to 500', async () => {
    mockTxResult = [{ n: 1 }, { n: 2 }, { n: 3 }];
    const app = createApp();
    const res = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT n FROM nums', limit: 2 }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.rowCount, 2);
    assert.equal(body.truncated, true);
    assert.deepEqual(body.rows, [{ n: 1 }, { n: 2 }]);
    assert.equal(mockTxUnsafeCalls[3].query, 'SELECT * FROM (SELECT n FROM nums) AS _q LIMIT 3');

    mockTxUnsafeCalls.length = 0;
    await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT n FROM nums', limit: 9999 }),
    });
    assert.equal(mockTxUnsafeCalls[3].query, 'SELECT * FROM (SELECT n FROM nums) AS _q LIMIT 501');
  });

  it('returns 400 on invalid SQL, missing sql, or invalid limit', async () => {
    const app = createApp();

    const r1 = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'DROP TABLE runs' }),
    });
    assert.equal(r1.status, 400);

    const r2 = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 400);

    const r3 = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT 1', limit: 0 }),
    });
    assert.equal(r3.status, 400);
  });

  it('returns 408 on statement timeout (57014) and 400 on syntax errors', async () => {
    const app = createApp();

    mockTxError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const timeoutRes = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT pg_sleep(10)' }),
    });
    assert.equal(timeoutRes.status, 408);
    const timeoutBody = await timeoutRes.json();
    assert.match(timeoutBody.error, /timed out/i);

    mockTxError = Object.assign(new Error('syntax error at or near "FROM"'), { code: '42601' });
    const syntaxRes = await app.request('/api/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT FROM' }),
    });
    assert.equal(syntaxRes.status, 400);
    const syntaxBody = await syntaxRes.json();
    assert.match(syntaxBody.error, /syntax error/i);
  });
});
