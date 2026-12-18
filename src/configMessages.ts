/**
 * Shared, user-facing configuration error messages.
 *
 * This module is intentionally side-effect free so every entry point (server,
 * CLI) can import it without pulling in database or storage clients.
 */

/** Error shown when the required DATABASE_URL environment variable is missing. */
export const DATABASE_URL_REQUIRED =
  'DATABASE_URL is not set. Set it to your database connection string, e.g. postgresql://user:pass@host:5432/zen_reporter.';
