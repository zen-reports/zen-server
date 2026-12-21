/**
 * Shared, user-facing startup and configuration messages.
 *
 * This module is intentionally side-effect free so every entry point (server,
 * CLI) can import it without pulling in database or storage clients.
 */

/** Error shown when the required DATABASE_URL environment variable is missing. */
export const DATABASE_URL_REQUIRED =
  'DATABASE_URL is not set. Set it to your database connection string, e.g. postgresql://user:pass@host:5432/zen_reporter.';

/**
 * Actionable one-line hint for listen failures the operator can fix directly,
 * or `undefined` when the failure has no standard remedy (the caller then logs
 * the raw error instead).
 *
 * @param code - Node errno code of the listen failure, when available.
 * @param port - Port the server tried to bind.
 * @returns The hint naming the port and the remedy.
 */
export function listenFailureHint(code: string | undefined, port: number): string | undefined {
  switch (code) {
    case 'EADDRINUSE': {
      // Suggest the next port only when it is still within the valid range.
      const freePort =
        port + 1 <= 65535 ? `, or start this server on a free port, e.g. PORT=${port + 1}` : '';
      return `Port ${port} is already in use. Stop the other process${freePort}.`;
    }
    case 'EACCES':
      return `Permission denied to bind port ${port}. Ports below 1024 require elevated privileges; use an unprivileged port instead.`;
    default:
      return undefined;
  }
}
