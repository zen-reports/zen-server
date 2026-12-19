import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Env } from '../types.js';

let mockSchemaRows: Array<{
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}> = [];

await mock.module('../db/index.js', {
  exports: {
    sql: {},
    db: {
      execute: async () => mockSchemaRows,
    },
  },
});

const { schemaRouter } = await import('./schema.js');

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
  app.route('/api/v1/schema', schemaRouter);
  return app;
}

describe('GET /api/v1/schema', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const app = createApp(false);
    const res = await app.request('/api/v1/schema');
    assert.equal(res.status, 401);
  });

  it('returns grouped public tables and columns', async () => {
    mockSchemaRows = [
      { table_name: 'runs', column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
      { table_name: 'runs', column_name: 'project_id', data_type: 'text', is_nullable: 'NO' },
      {
        table_name: 'test_cases',
        column_name: 'duration_ms',
        data_type: 'integer',
        is_nullable: 'YES',
      },
    ];

    const app = createApp();
    const res = await app.request('/api/v1/schema');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      tables: [
        {
          name: 'runs',
          columns: [
            { name: 'id', type: 'uuid', nullable: false },
            { name: 'project_id', type: 'text', nullable: false },
          ],
        },
        {
          name: 'test_cases',
          columns: [{ name: 'duration_ms', type: 'integer', nullable: true }],
        },
      ],
    });
  });
});
