#!/usr/bin/env node
/**
 * Zen Server CLI entry point.
 *
 * Subcommands:
 *   zs serve            Start the ingestion/reporting server (default).
 *   zs migrate          Apply pending DB migrations without starting the server.
 *   zs tenant <cmd>     Provision and list tenants directly against the database.
 *   zs key <cmd>        Manage org-wide and project-scoped API keys.
 *   zs help             Show usage.
 */
import { DATABASE_URL_REQUIRED } from './configMessages.js';
import { runMigrations } from './db/migrate.js';
import { KEY_USAGE, runKeyCommand, runTenantCommand, TENANT_USAGE } from './tenantCommands.js';

const USAGE = `Usage: zs [command]

Commands:
  serve                                Start the server (default when no command is given).
  migrate                              Apply pending database migrations and exit.
  tenant create <name> [--id <id>]     Create a tenant (without API keys).
  tenant list [<name>]                 List tenants and their API keys.
  key create [...]                     Create an org-wide or project-scoped API key.
  key list [...]                       List API keys and their project scope.
  key revoke <keyId>                   Revoke an API key by its key id.
  help                                 Show this help.

Environment:
  DATABASE_URL      Postgres connection string (required).
  STORAGE_PROVIDER  Storage backend: s3 | gcp | azure (see docs/configuration.md).
  PORT              HTTP port for the server (default 3000).
  NODE_ENV          Set to "production" to skip the default dev tenant bootstrap.

Run \`zs tenant help\` or \`zs key help\` for full command options.
`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const requiresDatabase = command === 'migrate' || command === 'tenant' || command === 'key';
  if (requiresDatabase && !process.env.DATABASE_URL) {
    console.error('[zen-server]', DATABASE_URL_REQUIRED);
    process.exit(1);
  }
  switch (command) {
    case undefined:
    case 'serve': {
      const { bootstrap } = await import('./server.js');
      await bootstrap();
      return;
    }
    case 'migrate':
      await runMigrations();
      return;
    case 'tenant':
      await runTenantCommand(args);
      return;
    case 'key':
      await runKeyCommand(args);
      return;
    case 'help':
      console.log(USAGE);
      console.log();
      console.log(TENANT_USAGE);
      console.log();
      console.log(KEY_USAGE);
      return;
    default:
      throw new Error(`Unknown command: ${command}. Run \`zs help\`.`);
  }
}

main().catch((err) => {
  console.error('[zen-server] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
