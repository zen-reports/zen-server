#!/usr/bin/env node
/**
 * Zen Server CLI entry point.
 *
 * Subcommands:
 *   zs serve            Start the ingestion/reporting server (default).
 *   zs migrate          Apply pending DB migrations without starting the server.
 *   zs tenant <cmd>     Provision tenants and API keys directly against the database.
 *   zs help             Show usage.
 */
import { runMigrations } from './db/migrate.js';
import { runTenantCommand, TENANT_USAGE } from './tenantCommands.js';

const USAGE = `Usage: zs [command]

Commands:
  serve                       Start the server (default when no command is given).
  migrate                     Apply pending database migrations and exit.
  tenant create <name> [...]  Create a tenant with one API key.
  tenant list [<name>]        List tenants and their API keys.
  tenant revoke <keyId>       Revoke an API key by its key id.
  help                        Show this help.

Environment:
  DATABASE_URL      Postgres connection string (defaults to the local dev database).
  STORAGE_PROVIDER  Storage backend: aws | azure | gcp | fs (see docs/api.md).
  PORT              HTTP port for the server (default 3000).
  NODE_ENV          Set to "production" to skip the default dev tenant bootstrap.

Run \`zs tenant help\` for full tenant command options.
`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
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
    case 'help':
      console.log(USAGE);
      console.log();
      console.log(TENANT_USAGE);
      return;
    default:
      throw new Error(`Unknown command: ${command}. Run \`zs help\`.`);
  }
}

main().catch((err) => {
  console.error('[zen-server] Failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
