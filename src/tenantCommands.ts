import crypto from 'node:crypto';
import { db, sql } from './db/index.js';
import { and, eq } from 'drizzle-orm';
import { tenants, apiKeys } from './db/schema.js';
import { hashApiKey } from './services/auth.js';

export const TENANT_USAGE = `Tenant commands:
  zs tenant create <name> [--id <tenantId>] [--project <projectId>] [--read-only] [--key <plaintext>] [--key-env <VAR>] [--key-name <name>]
      Create a tenant and exactly one API key for it in a single transaction.
      The auto-created key is org-wide (always read-only) when --project is omitted,
      or project-scoped when --project <projectId> is passed. Recommended: omit
      --project so the tenant gets an org-wide read-only admin key, then add
      per-project keys with \`zs key create --tenant <id> --project <projectId>\`.
      Pass --read-only to restrict a project-scoped key to read-only endpoints.
      The plaintext key is printed exactly once.
      The key is taken from --key, from the environment variable named by --key-env,
      or generated if neither is given. Prefer --key-env over --key: command-line
      values are visible in process listings and shell history. Self-supplied keys
      should be long and random; only their SHA-256 hash is stored.
  zs tenant list [<name>]
      List tenants and their API keys (optionally filtered by tenant name).
  zs tenant revoke <keyId>
      Revoke an API key by its key id (alias for \`zs key revoke\`).
  zs tenant help
      Show this help.

Environment:
  DATABASE_URL - Postgres connection string for the environment to provision (required).
`;

export const KEY_USAGE = `Key commands:
  zs key create --tenant <tenantId> [--project <projectId>] [--read-only] [--name <name>] [--key <plaintext>] [--key-env <VAR>]
      Create an API key for an existing tenant.
      Omit --project for an org-wide read-only key, or pass --project <projectId> for a project-scoped key.
      Pass --read-only to restrict a project-scoped key to read-only endpoints.
      The plaintext key is printed exactly once.
  zs key list [--tenant <tenantId>] [--project <projectId>]
      List API keys and their project scope.
  zs key revoke <keyId>
      Revoke an API key by its key id.
  zs key help
      Show this help.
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

/**
 * Resolves a plaintext API key from `--key`, `--key-env`, or random generation.
 *
 * @param key - Explicit plaintext key from `--key`.
 * @param keyEnv - Name of the environment variable holding the plaintext key.
 * @returns Resolved plaintext API key.
 */
function resolveKeyPlaintext(key?: string, keyEnv?: string): string {
  const envKey = keyEnv ? process.env[keyEnv] : undefined;
  if (keyEnv && !envKey) {
    throw new Error(`Environment variable "${keyEnv}" is not set.`);
  }
  return key || envKey || generateApiKey();
}

/**
 * Formats an API key's project scope for CLI output.
 *
 * @param projectId - Bound project ID, or `null` for org-wide keys.
 * @returns Human-readable scope badge.
 */
function formatKeyScope(projectId: string | null, readOnly = false): string {
  const scope = projectId ? `[project: ${projectId}]` : '[org-wide]';
  return readOnly ? `${scope} [read-only]` : scope;
}

/**
 * Parses `--flag value` pairs, boolean flags, and optional single positional argument from CLI args.
 *
 * @param args - Raw CLI argument array.
 * @param allowedFlags - Flag names expecting a non-empty string value.
 * @param helpCmd - Help command shown in error messages (e.g. `zs key help`).
 * @param allowPositional - Whether a single positional argument is permitted.
 * @param booleanFlags - Flag names that take no value.
 * @returns Parsed flag map, boolean flags set, and optional positional argument.
 */
function parseCliArgs(
  args: string[],
  allowedFlags: readonly string[],
  helpCmd: string,
  allowPositional = false,
  booleanFlags: readonly string[] = []
): { flags: Record<string, string>; booleans: Set<string>; positional?: string } {
  const flags: Record<string, string> = {};
  const booleans = new Set<string>();
  let positional: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (booleanFlags.includes(arg)) {
      booleans.add(arg);
    } else if (allowedFlags.includes(arg)) {
      const rawValue = args[i + 1];
      if (rawValue === undefined) {
        throw new Error(`Missing value for ${arg}. Run \`${helpCmd}\`.`);
      }
      const trimmed = rawValue.trim();
      if (!trimmed) {
        throw new Error(`Value for ${arg} cannot be empty. Run \`${helpCmd}\`.`);
      }
      flags[arg] = trimmed;
      i += 1;
    } else if (allowPositional && !arg.startsWith('--') && !positional) {
      positional = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}. Run \`${helpCmd}\`.`);
    }
  }

  return { flags, booleans, positional };
}

/**
 * Builds an `apiKeys` insert row for a tenant and plaintext key.
 *
 * @param tenantId - Owning tenant ID.
 * @param plaintext - Plaintext API key to hash.
 * @param name - Human-readable key label.
 * @param projectId - Optional project scope (`null` for org-wide).
 * @param readOnly - Whether the key is restricted to read-only endpoints.
 * @returns Row values ready for `db.insert(apiKeys)`.
 */
function buildNewApiKeyValues(
  tenantId: string,
  plaintext: string,
  name: string,
  projectId?: string,
  readOnly = false
) {
  return {
    id: `${tenantId}-key-${crypto.randomBytes(4).toString('hex')}`,
    tenantId,
    keyHash: hashApiKey(plaintext),
    name,
    projectId: projectId ?? null,
    readOnly,
  };
}

/**
 * Prints created tenant + API key details and the one-time plaintext key.
 *
 * @param prefix - Log prefix (`tenant` or `key`).
 * @param tenant - Tenant summary.
 * @param apiKey - Created API key summary.
 * @param plaintext - One-time plaintext key.
 */
function printCreatedKeyDetails(
  prefix: string,
  tenant: { id: string; name: string },
  apiKey: { id: string; name: string; projectId: string | null; readOnly: boolean },
  plaintext: string
): void {
  console.log(`[${prefix}]   Tenant:  ${tenant.id} (${tenant.name})`);
  console.log(
    `[${prefix}]   Key:     ${apiKey.id} (${apiKey.name}) ${formatKeyScope(apiKey.projectId, apiKey.readOnly)}`
  );
  console.log(`[${prefix}]   Plaintext API key (shown once — store it somewhere safe):`);
  console.log(`[${prefix}]   ${plaintext}`);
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
  const {
    flags,
    booleans,
    positional: name,
  } = parseCliArgs(
    args,
    ['--id', '--project', '--key', '--key-env', '--key-name'],
    'zs tenant help',
    true,
    ['--read-only']
  );
  if (!name) {
    throw new Error('Missing tenant name. Run `zs tenant help`.');
  }
  const id = flags['--id'] || slugify(name);
  const projectId = flags['--project'];
  // Org-wide keys (no --project) are always strictly read-only.
  const readOnly = projectId ? booleans.has('--read-only') : true;
  const keyName = flags['--key-name'] || 'Primary API Key';
  const plaintext = resolveKeyPlaintext(flags['--key'], flags['--key-env']);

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
      .values(buildNewApiKeyValues(createdTenant.id, plaintext, keyName, projectId, readOnly))
      .returning({
        id: apiKeys.id,
        name: apiKeys.name,
        projectId: apiKeys.projectId,
        readOnly: apiKeys.readOnly,
        createdAt: apiKeys.createdAt,
      })
      .then((rows) => rows[0]);

    return { tenant: createdTenant, apiKey: createdKey };
  });

  console.log('[tenant] Tenant created.');
  printCreatedKeyDetails('tenant', tenant, apiKey, plaintext);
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
        `[tenant]   Key:     ${key.id} (${key.name}) ${formatKeyScope(key.projectId, key.readOnly)}${key.revoked ? ' [REVOKED]' : ''} — created ${key.createdAt.toISOString()}`
      );
    }
  }
}

async function revokeKey(args: string[], prefix = 'tenant'): Promise<void> {
  const keyId = args[0];
  if (!keyId || args.length > 1) {
    throw new Error(`Usage: zs ${prefix} revoke <keyId>`);
  }
  const updated = await db
    .update(apiKeys)
    .set({ revoked: true })
    .where(eq(apiKeys.id, keyId))
    .returning({ id: apiKeys.id });
  if (updated.length === 0) {
    throw new Error(`No API key found with id "${keyId}".`);
  }
  console.log(`[${prefix}] API key ${updated[0].id} revoked.`);
}

/**
 * Creates an org-wide or project-scoped API key for an existing tenant.
 *
 * @param args - CLI arguments following `zs key create`.
 */
async function createKey(args: string[]): Promise<void> {
  const { flags, booleans } = parseCliArgs(
    args,
    ['--tenant', '--project', '--name', '--key', '--key-env'],
    'zs key help',
    false,
    ['--read-only']
  );
  const tenantId = flags['--tenant'];
  if (!tenantId) {
    throw new Error('Missing required --tenant <tenantId>. Run `zs key help`.');
  }

  const tenant = await db.query.tenants.findFirst({
    where: eq(tenants.id, tenantId),
  });
  if (!tenant) {
    throw new Error(`Tenant "${tenantId}" not found.`);
  }

  const projectId = flags['--project'];
  // Org-wide keys (no --project) are always strictly read-only.
  const readOnly = projectId ? booleans.has('--read-only') : true;
  const plaintext = resolveKeyPlaintext(flags['--key'], flags['--key-env']);
  const resolvedName = flags['--name'] || (projectId ? `${projectId} API Key` : 'Org-wide API Key');

  const [createdKey] = await db
    .insert(apiKeys)
    .values(buildNewApiKeyValues(tenant.id, plaintext, resolvedName, projectId, readOnly))
    .returning({
      id: apiKeys.id,
      name: apiKeys.name,
      projectId: apiKeys.projectId,
      readOnly: apiKeys.readOnly,
    });

  console.log('[key] API key created.');
  printCreatedKeyDetails('key', tenant, createdKey, plaintext);
}

/**
 * Lists API keys, optionally filtered by `--tenant` and/or `--project`.
 *
 * @param args - CLI arguments following `zs key list`.
 */
async function listKeys(args: string[]): Promise<void> {
  const { flags } = parseCliArgs(args, ['--tenant', '--project'], 'zs key help');
  const tenantId = flags['--tenant'];
  const projectId = flags['--project'];

  const conditions = [];
  if (tenantId) conditions.push(eq(apiKeys.tenantId, tenantId));
  if (projectId) conditions.push(eq(apiKeys.projectId, projectId));

  const keys = await db.query.apiKeys.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
  });

  if (keys.length === 0) {
    console.log('[key] No API keys found.');
    return;
  }

  for (const key of keys) {
    console.log(
      `[key] ${key.id} | tenant=${key.tenantId} | ${formatKeyScope(key.projectId, key.readOnly)} | ${key.name}${key.revoked ? ' [REVOKED]' : ''} — created ${key.createdAt.toISOString()}`
    );
  }
}

/**
 * Dispatches a `key` subcommand (create | list | revoke | help).
 * Closes the shared Postgres pool when done.
 */
export async function runKeyCommand(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case 'create':
        await createKey(rest);
        break;
      case 'list':
        await listKeys(rest);
        break;
      case 'revoke':
        await revokeKey(rest, 'key');
        break;
      case 'help':
      case undefined:
        console.log(KEY_USAGE);
        break;
      default:
        throw new Error(`Unknown key command: ${sub}. Run \`zs key help\`.`);
    }
  } finally {
    await sql.end();
  }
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
