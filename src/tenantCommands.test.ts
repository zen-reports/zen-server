/**
 * Unit tests for the tenant and API key CLI commands in `tenantCommands.ts`.
 *
 * Mocks the database module so tenant/key provisioning, listing, revocation,
 * argument validation, and pool cleanup can be exercised without PostgreSQL.
 * Run with `npm test`.
 */
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { apiKeys, tenants } from './db/schema.js';
import { hashApiKey } from './services/auth.js';

type TenantRow = { id: string; name: string };
type ApiKeyRow = {
  id: string;
  tenantId: string;
  name: string;
  projectId: string | null;
  readOnly: boolean;
  revoked: boolean;
  createdAt: Date;
};

const dbState = {
  tenantsList: [] as TenantRow[],
  tenantFirst: null as TenantRow | null,
  apiKeysList: [] as ApiKeyRow[],
  insertedTenants: [] as Array<Record<string, unknown>>,
  insertedKeys: [] as Array<Record<string, unknown>>,
  updatedKeys: [] as Array<Record<string, unknown>>,
  updateReturning: [] as Array<{ id: string }>,
  insertError: null as unknown,
  sqlEndCalls: 0,
};

const fakeDb = {
  query: {
    tenants: {
      findMany: async () => dbState.tenantsList,
      findFirst: async () => dbState.tenantFirst,
    },
    apiKeys: {
      findMany: async () => dbState.apiKeysList,
    },
  },
  insert: (table: unknown) => ({
    values: (values: Record<string, unknown>) => ({
      returning: async () => {
        if (dbState.insertError) throw dbState.insertError;
        if (table === tenants) {
          dbState.insertedTenants.push(values);
          return [{ id: values.id, name: values.name }];
        }
        if (table === apiKeys) {
          dbState.insertedKeys.push(values);
          return [
            {
              id: values.id,
              name: values.name,
              projectId: values.projectId,
              readOnly: values.readOnly,
            },
          ];
        }
        throw new Error('Unexpected table insert');
      },
    }),
  }),
  update: (table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: () => ({
        returning: async () => {
          if (table === apiKeys) {
            dbState.updatedKeys.push(values);
            return dbState.updateReturning;
          }
          throw new Error('Unexpected table update');
        },
      }),
    }),
  }),
};

mock.module('./db/index.js', {
  exports: {
    db: fakeDb,
    sql: Object.assign(() => {}, {
      end: async () => {
        dbState.sqlEndCalls += 1;
      },
    }),
    connectionString: '',
  },
});

const { KEY_USAGE, TENANT_USAGE, runKeyCommand, runTenantCommand } =
  await import('./tenantCommands.js');

const ENV_KEYS = ['ZEN_TEST_KEY'];
const savedEnv: Record<string, string | undefined> = {};
const savedLog = console.log;
let logs: string[] = [];

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  };
});

after(() => {
  console.log = savedLog;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  logs = [];
  dbState.tenantsList = [];
  dbState.tenantFirst = null;
  dbState.apiKeysList = [];
  dbState.insertedTenants = [];
  dbState.insertedKeys = [];
  dbState.updatedKeys = [];
  dbState.updateReturning = [];
  dbState.insertError = null;
  dbState.sqlEndCalls = 0;
});

describe('runTenantCommand', () => {
  it('creates only a tenant with a slug id and prints a next-step hint', async () => {
    await runTenantCommand(['create', 'Acme Inc!']);

    assert.deepEqual(dbState.insertedTenants, [{ id: 'acme-inc', name: 'Acme Inc!' }]);
    assert.deepEqual(dbState.insertedKeys, []);
    assert.equal(dbState.sqlEndCalls, 1);
    assert.ok(logs.some((line) => line.includes('Tenant created.')));
    assert.ok(logs.some((line) => line.includes('acme-inc (Acme Inc!)')));
    assert.ok(logs.some((line) => line.includes('zs key create --tenant acme-inc')));
  });

  it('uses explicit --id when creating a tenant', async () => {
    await runTenantCommand(['create', 'Acme Inc', '--id', 'custom-acme']);

    assert.deepEqual(dbState.insertedTenants, [{ id: 'custom-acme', name: 'Acme Inc' }]);
    assert.deepEqual(dbState.insertedKeys, []);
  });

  it('falls back to a generated slug when the tenant name has no alphanumeric characters', async () => {
    await runTenantCommand(['create', '!!!']);

    assert.equal(dbState.insertedTenants.length, 1);
    assert.match(String(dbState.insertedTenants[0].id), /^tenant-[0-9a-f]{8}$/);
  });

  it('reports duplicate tenant errors cleanly on unique violations (direct and wrapped)', async () => {
    dbState.insertError = { code: '23505' };

    await assert.rejects(() => runTenantCommand(['create', 'Acme']), {
      message: 'Tenant "acme" already exists. Use a different name or --id.',
    });
    assert.equal(dbState.sqlEndCalls, 1);

    dbState.insertError = new Error('Failed query', { cause: { code: '23505' } });
    await assert.rejects(() => runTenantCommand(['create', 'Acme']), {
      message: 'Tenant "acme" already exists. Use a different name or --id.',
    });
    assert.equal(dbState.sqlEndCalls, 2);
  });

  it('rethrows non-unique database errors during tenant creation', async () => {
    dbState.insertError = new Error('connection reset');

    await assert.rejects(() => runTenantCommand(['create', 'Acme']), {
      message: 'connection reset',
    });
  });

  it('rejects missing tenant name', async () => {
    await assert.rejects(() => runTenantCommand(['create']), {
      message: 'Missing tenant name. Run `zs tenant help`.',
    });
  });

  for (const flag of [
    ['--project', 'web'],
    ['--read-only'],
    ['--key', 'secret'],
    ['--key-env', 'ZEN_TEST_KEY'],
    ['--key-name', 'Primary'],
  ]) {
    it(`rejects removed key flag ${flag[0]} on tenant create`, async () => {
      await assert.rejects(
        () => runTenantCommand(['create', 'Acme', ...flag]),
        /Unexpected argument/
      );
      assert.deepEqual(dbState.insertedTenants, []);
      assert.deepEqual(dbState.insertedKeys, []);
    });
  }

  it('rejects removed revoke subcommand', async () => {
    await assert.rejects(() => runTenantCommand(['revoke', 'acme-key-1']), {
      message: 'Unknown tenant command: revoke. Run `zs tenant help`.',
    });
  });

  it('lists tenants and their keys as aligned tables', async () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    dbState.tenantsList = [
      { id: 'acme', name: 'Acme Inc' },
      { id: 'beta', name: 'Beta Corp' },
    ];
    dbState.apiKeysList = [
      {
        id: 'acme-key-1',
        tenantId: 'acme',
        name: 'Dashboard',
        projectId: null,
        readOnly: true,
        revoked: false,
        createdAt,
      },
      {
        id: 'acme-key-2',
        tenantId: 'acme',
        name: 'Web CI',
        projectId: 'web',
        readOnly: false,
        revoked: true,
        createdAt,
      },
    ];

    await runTenantCommand(['list']);

    assert.equal(logs[0], 'Tenant: acme (Acme Inc)');
    assert.equal(logs[1], '  KEY ID      NAME       SCOPE         ACCESS      STATUS   CREATED');
    assert.equal(
      logs[2],
      '  ----------  ---------  ------------  ----------  -------  ------------------------'
    );
    assert.equal(
      logs[3],
      '  acme-key-1  Dashboard  org-wide      read-only   active   2026-01-01T00:00:00.000Z'
    );
    assert.equal(
      logs[4],
      '  acme-key-2  Web CI     project: web  read/write  revoked  2026-01-01T00:00:00.000Z'
    );
    assert.equal(logs[5], '');
    assert.equal(logs[6], 'Tenant: beta (Beta Corp)');
  });

  it('handles tenants with no API keys and empty filtered lists', async () => {
    dbState.tenantsList = [{ id: 'acme', name: 'Acme' }];
    await runTenantCommand(['list']);
    assert.ok(logs.some((line) => line.includes('(no API keys)')));

    logs = [];
    dbState.tenantsList = [];
    await runTenantCommand(['list']);
    assert.ok(logs.some((line) => line.includes('No tenants found.')));

    logs = [];
    await runTenantCommand(['list', 'Missing']);
    assert.ok(logs.some((line) => line.includes('No tenant named "Missing".')));
  });

  it('rejects extra arguments on tenant list', async () => {
    await assert.rejects(() => runTenantCommand(['list', 'Acme', 'Extra']), {
      message: 'Expected at most one argument (tenant name). Run `zs tenant help`.',
    });
  });

  it('prints help text for help and missing subcommands', async () => {
    await runTenantCommand(['help']);
    assert.equal(logs[0], TENANT_USAGE);
    assert.ok(!TENANT_USAGE.includes('revoke'));
    assert.ok(!TENANT_USAGE.includes('--key-name'));

    logs = [];
    await runTenantCommand([]);
    assert.equal(logs[0], TENANT_USAGE);
  });
});

describe('runKeyCommand', () => {
  it('creates an org-wide read-only key when --project is omitted', async () => {
    dbState.tenantFirst = { id: 'acme', name: 'Acme Inc' };

    await runKeyCommand(['create', '--tenant', 'acme']);

    assert.equal(dbState.insertedKeys.length, 1);
    const key = dbState.insertedKeys[0];
    assert.equal(key.tenantId, 'acme');
    assert.equal(key.projectId, null);
    assert.equal(key.readOnly, true);
    assert.equal(key.name, 'Org-wide API Key');
    assert.match(String(key.id), /^acme-key-[0-9a-f]{8}$/);
    assert.ok(logs.some((line) => line.includes('[org-wide] [read-only]')));
    assert.ok(logs.some((line) => line.includes('zr_live_')));
  });

  it('creates a project-scoped read/write key when --project is passed', async () => {
    dbState.tenantFirst = { id: 'acme', name: 'Acme Inc' };
    process.env.ZEN_TEST_KEY = 'env-secret-key';

    await runKeyCommand([
      'create',
      '--tenant',
      'acme',
      '--project',
      'web',
      '--key-env',
      'ZEN_TEST_KEY',
    ]);

    const key = dbState.insertedKeys[0];
    assert.equal(key.projectId, 'web');
    assert.equal(key.readOnly, false);
    assert.equal(key.name, 'web API Key');
    assert.equal(key.keyHash, hashApiKey('env-secret-key'));
    assert.ok(logs.some((line) => line.includes('env-secret-key')));
  });

  it('creates a project-scoped read-only key with --read-only and explicit --name and --key', async () => {
    dbState.tenantFirst = { id: 'acme', name: 'Acme Inc' };

    await runKeyCommand([
      'create',
      '--tenant',
      'acme',
      '--project',
      'web',
      '--read-only',
      '--name',
      'Viewer',
      '--key',
      'plain-key',
    ]);

    const key = dbState.insertedKeys[0];
    assert.equal(key.projectId, 'web');
    assert.equal(key.readOnly, true);
    assert.equal(key.name, 'Viewer');
    assert.equal(key.keyHash, hashApiKey('plain-key'));
    assert.ok(logs.some((line) => line.includes('[project: web] [read-only]')));
  });

  it('validates missing tenant, unknown tenant, unset env var, and bad flags', async () => {
    await assert.rejects(() => runKeyCommand(['create']), {
      message: 'Missing required --tenant <tenantId>. Run `zs key help`.',
    });

    await assert.rejects(() => runKeyCommand(['create', '--tenant', 'missing']), {
      message: 'Tenant "missing" not found.',
    });

    dbState.tenantFirst = { id: 'acme', name: 'Acme' };
    await assert.rejects(
      () => runKeyCommand(['create', '--tenant', 'acme', '--key-env', 'ZEN_TEST_KEY']),
      { message: 'Environment variable "ZEN_TEST_KEY" is not set.' }
    );

    await assert.rejects(() => runKeyCommand(['create', '--tenant']), {
      message: 'Missing value for --tenant. Run `zs key help`.',
    });

    await assert.rejects(() => runKeyCommand(['create', '--tenant', '   ']), {
      message: 'Value for --tenant cannot be empty. Run `zs key help`.',
    });
  });

  it('reports duplicate API key errors cleanly on unique violations (direct and wrapped)', async () => {
    dbState.tenantFirst = { id: 'acme', name: 'Acme Inc' };
    dbState.insertError = { code: '23505' };

    await assert.rejects(
      () => runKeyCommand(['create', '--tenant', 'acme', '--key', 'duplicate-secret']),
      {
        message:
          'An API key with that value already exists. Provide a unique key or omit --key/--key-env to generate one.',
      }
    );
    assert.equal(dbState.sqlEndCalls, 1);

    dbState.insertError = new Error('Failed query', { cause: { code: '23505' } });
    await assert.rejects(
      () => runKeyCommand(['create', '--tenant', 'acme', '--key', 'duplicate-secret']),
      {
        message:
          'An API key with that value already exists. Provide a unique key or omit --key/--key-env to generate one.',
      }
    );
    assert.equal(dbState.sqlEndCalls, 2);
  });

  it('rethrows non-unique database errors during key creation', async () => {
    dbState.tenantFirst = { id: 'acme', name: 'Acme Inc' };
    dbState.insertError = new Error('connection reset');

    await assert.rejects(() => runKeyCommand(['create', '--tenant', 'acme']), {
      message: 'connection reset',
    });
  });

  it('lists keys as an aligned table with and without filters', async () => {
    await runKeyCommand(['list']);
    assert.ok(logs.some((line) => line.includes('No API keys found.')));

    logs = [];
    dbState.apiKeysList = [
      {
        id: 'acme-key-1',
        tenantId: 'acme',
        name: 'Web CI',
        projectId: 'web',
        readOnly: false,
        revoked: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'acme-key-2',
        tenantId: 'acme',
        name: 'Dashboard',
        projectId: null,
        readOnly: true,
        revoked: false,
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ];
    await runKeyCommand(['list', '--tenant', 'acme', '--project', 'web']);
    assert.equal(
      logs[0],
      'KEY ID      TENANT  NAME       SCOPE         ACCESS      STATUS   CREATED'
    );
    assert.equal(
      logs[1],
      '----------  ------  ---------  ------------  ----------  -------  ------------------------'
    );
    assert.equal(
      logs[2],
      'acme-key-1  acme    Web CI     project: web  read/write  revoked  2026-01-01T00:00:00.000Z'
    );
    assert.equal(
      logs[3],
      'acme-key-2  acme    Dashboard  org-wide      read-only   active   2026-01-02T00:00:00.000Z'
    );
  });

  it('revokes an existing key and errors on missing or invalid ids', async () => {
    dbState.updateReturning = [{ id: 'acme-key-1' }];
    await runKeyCommand(['revoke', 'acme-key-1']);
    assert.deepEqual(dbState.updatedKeys, [{ revoked: true }]);
    assert.ok(logs.some((line) => line.includes('[key] API key acme-key-1 revoked.')));

    dbState.updateReturning = [];
    await assert.rejects(() => runKeyCommand(['revoke', 'missing']), {
      message: 'No API key found with id "missing".',
    });

    await assert.rejects(() => runKeyCommand(['revoke']), {
      message: 'Usage: zs key revoke <keyId>',
    });

    await assert.rejects(() => runKeyCommand(['revoke', 'a', 'b']), {
      message: 'Usage: zs key revoke <keyId>',
    });
  });

  it('prints help text and rejects unknown subcommands', async () => {
    await runKeyCommand(['help']);
    assert.equal(logs[0], KEY_USAGE);
    assert.ok(KEY_USAGE.includes('--key-env'));

    logs = [];
    await runKeyCommand([]);
    assert.equal(logs[0], KEY_USAGE);

    await assert.rejects(() => runKeyCommand(['bogus']), {
      message: 'Unknown key command: bogus. Run `zs key help`.',
    });
  });
});
