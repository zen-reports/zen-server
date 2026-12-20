import crypto from 'node:crypto';
import { db, sql } from './db/index.js';
import { and, eq } from 'drizzle-orm';
import { tenants, apiKeys } from './db/schema.js';
import { hashApiKey } from './services/auth.js';

export const TENANT_USAGE = `Tenant commands:
  zs tenant create <name> [--id <tenantId>]
      Create a tenant without creating any API keys.
      Provision API keys separately with \`zs key create --tenant <id> [...]\`.
  zs tenant list [<name>]
      List tenants and their API keys (optionally filtered by tenant name).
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
      The key is taken from --key, from the environment variable named by --key-env,
      or generated if neither is given. Prefer --key-env over --key: command-line
      values are visible in process listings and shell history. Self-supplied keys
      should be long and random; only their SHA-256 hash is stored.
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
 * Formats tabular rows as aligned plain-text lines with a header underline.
 *
 * @param headers - Column header labels.
 * @param rows - Row cell arrays matching `headers` order.
 * @param indent - Optional prefix applied to every output line.
 * @returns Formatted lines ready to log.
 */
function formatTable(headers: string[], rows: string[][], indent = ''): string[] {
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => row[i].length))
  );
  const formatRow = (cells: string[]) =>
    cells.map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ');
  const separator = widths.map((w) => '-'.repeat(w)).join('  ');
  return [
    `${indent}${formatRow(headers)}`,
    `${indent}${separator}`,
    ...rows.map((row) => `${indent}${formatRow(row)}`),
  ];
}

/**
 * Converts API key rows into column headers and cell arrays for table display.
 *
 * @param keys - API key records from the database.
 * @param includeTenant - Whether to include a `TENANT` column.
 * @returns Column headers and row values.
 */
function buildKeyTableRows(
  keys: Array<{
    id: string;
    tenantId: string;
    name: string;
    projectId: string | null;
    readOnly: boolean;
    revoked: boolean;
    createdAt: Date;
  }>,
  includeTenant: boolean
): { headers: string[]; rows: string[][] } {
  const headers = includeTenant
    ? ['KEY ID', 'TENANT', 'NAME', 'SCOPE', 'ACCESS', 'STATUS', 'CREATED']
    : ['KEY ID', 'NAME', 'SCOPE', 'ACCESS', 'STATUS', 'CREATED'];
  const rows = keys.map((key) => {
    const scope = key.projectId ? `project: ${key.projectId}` : 'org-wide';
    const access = key.readOnly ? 'read-only' : 'read/write';
    const status = key.revoked ? 'revoked' : 'active';
    const created = key.createdAt.toISOString();
    return includeTenant
      ? [key.id, key.tenantId, key.name, scope, access, status, created]
      : [key.id, key.name, scope, access, status, created];
  });
  return { headers, rows };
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
  projectId: string | undefined,
  readOnly: boolean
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
 * Prints created API key details and the one-time plaintext key.
 *
 * @param tenant - Tenant summary.
 * @param apiKey - Created API key summary.
 * @param plaintext - One-time plaintext key.
 */
function printCreatedKeyDetails(
  tenant: { id: string; name: string },
  apiKey: { id: string; name: string; projectId: string | null; readOnly: boolean },
  plaintext: string
): void {
  console.log(`[key]   Tenant:  ${tenant.id} (${tenant.name})`);
  console.log(
    `[key]   Key:     ${apiKey.id} (${apiKey.name}) ${formatKeyScope(apiKey.projectId, apiKey.readOnly)}`
  );
  console.log('[key]   Plaintext API key (shown once — store it somewhere safe):');
  console.log(`[key]   ${plaintext}`);
}

/**
 * Detects Postgres unique-violation errors (`23505`), including when wrapped
 * in `err.cause` (e.g. Drizzle's `DrizzleQueryError`).
 *
 * @param err - Unknown error value thrown by a database insert.
 * @returns True when the error or any `cause` in its chain has code `23505`.
 */
function isUniqueViolation(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23505') return true;
    current = candidate.cause;
  }
  return false;
}

async function createTenant(args: string[]): Promise<void> {
  const { flags, positional: name } = parseCliArgs(args, ['--id'], 'zs tenant help', true);
  if (!name) {
    throw new Error('Missing tenant name. Run `zs tenant help`.');
  }
  const id = flags['--id'] || slugify(name);

  const tenant = await db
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

  console.log('[tenant] Tenant created.');
  console.log(`[tenant]   Tenant:  ${tenant.id} (${tenant.name})`);
  console.log(`[tenant]   Next:    zs key create --tenant ${tenant.id} [--project <projectId>]`);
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

  for (let i = 0; i < rows.length; i++) {
    const tenant = rows[i];
    if (i > 0) console.log();
    console.log(`Tenant: ${tenant.id} (${tenant.name})`);
    const keys = await db.query.apiKeys.findMany({
      where: (k, { eq }) => eq(k.tenantId, tenant.id),
    });
    if (keys.length === 0) {
      console.log('  (no API keys)');
      continue;
    }
    const { headers, rows: keyRows } = buildKeyTableRows(keys, false);
    for (const line of formatTable(headers, keyRows, '  ')) {
      console.log(line);
    }
  }
}

async function revokeKey(args: string[]): Promise<void> {
  const keyId = args[0];
  if (!keyId || args.length > 1) {
    throw new Error('Usage: zs key revoke <keyId>');
  }
  const updated = await db
    .update(apiKeys)
    .set({ revoked: true })
    .where(eq(apiKeys.id, keyId))
    .returning({ id: apiKeys.id });
  if (updated.length === 0) {
    throw new Error(`No API key found with id "${keyId}".`);
  }
  console.log(`[key] API key ${updated[0].id} revoked.`);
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
    })
    .catch((err) => {
      if (isUniqueViolation(err)) {
        throw new Error(
          'An API key with that value already exists. Provide a unique key or omit --key/--key-env to generate one.'
        );
      }
      throw err;
    });

  console.log('[key] API key created.');
  printCreatedKeyDetails(tenant, createdKey, plaintext);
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

  const { headers, rows } = buildKeyTableRows(keys, true);
  for (const line of formatTable(headers, rows)) {
    console.log(line);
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
        await revokeKey(rest);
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
 * Dispatches a `tenant` subcommand (create | list | help).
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
