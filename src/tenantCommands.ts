import crypto from 'node:crypto';
import { db, sql } from './db/index.js';
import { eq } from 'drizzle-orm';
import { tenants, apiKeys } from './db/schema.js';
import { hashApiKey } from './services/auth.js';

export const TENANT_USAGE = `Tenant commands:
  zs tenant create <name> [--id <tenantId>] [--key <plaintext>] [--key-env <VAR>] [--key-name <name>]
      Create a tenant with one API key. The plaintext key is printed exactly once.
      The key is taken from --key, from the environment variable named by --key-env,
      or generated if neither is given. Prefer --key-env over --key: command-line
      values are visible in process listings and shell history. Self-supplied keys
      should be long and random; only their SHA-256 hash is stored.
  zs tenant list [<name>]
      List tenants and their API keys (optionally filtered by tenant name).
  zs tenant revoke <keyId>
      Revoke an API key by its key id.
  zs tenant help
      Show this help.

Environment:
  DATABASE_URL - Postgres connection string for the environment to provision.
                 Defaults to the same local development database as the server.
`;

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `tenant-${crypto.randomBytes(4).toString('hex')}`;
}

function generateApiKey(): string {
  return `zr_live_${crypto.randomBytes(32).toString('base64url')}`;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

async function createTenant(args: string[]): Promise<void> {
  let name: string | undefined;
  let id: string | undefined;
  let key: string | undefined;
  let keyEnv: string | undefined;
  let keyName = 'Primary API Key';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--id' || arg === '--key' || arg === '--key-env' || arg === '--key-name') {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${arg}. Run \`zs tenant help\`.`);
      }
      if (arg === '--id') {
        id = value;
      } else if (arg === '--key') {
        key = value;
      } else if (arg === '--key-env') {
        keyEnv = value;
      } else {
        keyName = value;
      }
      i += 1; // skip the flag's value token
    } else if (!name) {
      name = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}. Run \`zs tenant help\`.`);
    }
  }
  if (!name) {
    throw new Error('Missing tenant name. Run `zs tenant help`.');
  }
  id = id || slugify(name);

  const envKey = keyEnv ? process.env[keyEnv] : undefined;
  if (keyEnv && !envKey) {
    throw new Error(`Environment variable "${keyEnv}" is not set.`);
  }
  const plaintext = key || envKey || generateApiKey();

  const { tenant, apiKey } = await db.transaction(async (tx) => {
    const createdTenant = await tx
      .insert(tenants)
      .values({ id, name })
      .returning({ id: tenants.id, name: tenants.name })
      .then((rows) => rows[0])
      .catch((err) => {
        if (isUniqueViolation(err)) {
          throw new Error(`Tenant "${id}" already exists. Use a different name or --id.`);
        }
        throw err;
      });

    const createdKey = await tx
      .insert(apiKeys)
      .values({
        id: `${createdTenant.id}-key-${crypto.randomBytes(4).toString('hex')}`,
        tenantId: createdTenant.id,
        keyHash: hashApiKey(plaintext),
        name: keyName,
      })
      .returning({ id: apiKeys.id, name: apiKeys.name, createdAt: apiKeys.createdAt })
      .then((rows) => rows[0]);

    return { tenant: createdTenant, apiKey: createdKey };
  });

  console.log('[tenant] Tenant created.');
  console.log(`[tenant]   Tenant:  ${tenant.id} (${tenant.name})`);
  console.log(`[tenant]   Key:     ${apiKey.id} (${apiKey.name})`);
  console.log('[tenant]   Plaintext API key (shown once — store it somewhere safe):');
  console.log(`[tenant]   ${plaintext}`);
}

async function listTenants(args: string[]): Promise<void> {
  const filterName = args[0];
  if (filterName !== undefined && args.length > 1) {
    throw new Error('Expected at most one argument (tenant name). Run `zs tenant help`.');
  }

  const rows = filterName
    ? await db.query.tenants.findMany({
        where: (t, { eq }) => eq(t.name, filterName),
      })
    : await db.query.tenants.findMany();

  if (rows.length === 0) {
    console.log(
      filterName ? `[tenant] No tenant named "${filterName}".` : '[tenant] No tenants found.'
    );
    return;
  }

  for (const tenant of rows) {
    console.log(`[tenant] Tenant:  ${tenant.id} (${tenant.name})`);
    const keys = await db.query.apiKeys.findMany({
      where: (k, { eq }) => eq(k.tenantId, tenant.id),
    });
    if (keys.length === 0) {
      console.log('[tenant]   (no API keys)');
    }
    for (const key of keys) {
      console.log(
        `[tenant]   Key:     ${key.id} (${key.name})${key.revoked ? ' [REVOKED]' : ''} — created ${key.createdAt.toISOString()}`
      );
    }
  }
}

async function revokeKey(args: string[]): Promise<void> {
  const keyId = args[0];
  if (!keyId || args.length > 1) {
    throw new Error('Usage: zs tenant revoke <keyId>');
  }
  const updated = await db
    .update(apiKeys)
    .set({ revoked: true })
    .where(eq(apiKeys.id, keyId))
    .returning({ id: apiKeys.id });
  if (updated.length === 0) {
    throw new Error(`No API key found with id "${keyId}".`);
  }
  console.log(`[tenant] API key ${updated[0].id} revoked.`);
}

/**
 * Dispatches a `tenant` subcommand (create | list | revoke | help).
 * Closes the shared Postgres pool when done.
 */
export async function runTenantCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case 'create':
        await createTenant(rest);
        break;
      case 'list':
        await listTenants(rest);
        break;
      case 'revoke':
        await revokeKey(rest);
        break;
      case 'help':
      case undefined:
        console.log(TENANT_USAGE);
        break;
      default:
        throw new Error(`Unknown tenant command: ${sub}. Run \`zs tenant help\`.`);
    }
  } finally {
    await sql.end();
  }
}
