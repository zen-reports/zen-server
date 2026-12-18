import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { ensureDefaultTenant, authMiddleware } from './services/auth.js';
import { runsRouter } from './routes/runs.js';
import { historyRouter } from './routes/history.js';
import { projectsRouter } from './routes/projects.js';
import { sql } from './db/index.js';
import { storage } from './services/storage.js';
import { runStartupChecks } from './preflight.js';
import type { Env } from './types.js';

export const app = new Hono<Env>();

// Global middlewares
app.use('*', logger());
app.use('*', cors());

// Health check endpoint
app.get('/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Authenticated API routes
const api = new Hono<Env>();
api.use('*', authMiddleware);
api.route('/runs', runsRouter);
api.route('/history', historyRouter);
api.route('/projects', projectsRouter);

app.route('/api/v1', api);

const PORT = parseInt(process.env.PORT || '3000', 10);

/**
 * Closes the database connection pool, ignoring errors that occur during shutdown.
 */
export async function closeDatabase(): Promise<void> {
  try {
    await sql.end({ timeout: 1 });
  } catch {
    // Pool already closed or no connection was ever established.
  }
}

let server: ReturnType<typeof serve> | undefined;
let shuttingDown = false;

const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Shuts the server down: stops accepting new connections, drains in-flight
 * requests (bounded by a grace period), closes the database pool, and exits.
 *
 * Safe to call more than once — only the first call performs the shutdown, so
 * duplicate signals (common when a supervisor forwards them) are ignored.
 *
 * @param signal - Signal name to log, when the shutdown was signal-triggered.
 * @param exitCode - Process exit code to use after draining.
 */
async function shutdown(signal?: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (signal) {
    console.log(`[zen-server] ${signal} received, shutting down.`);
  }
  await Promise.race([
    new Promise<void>((resolve) => {
      if (server) {
        server.close(() => resolve());
      } else {
        resolve();
      }
    }),
    new Promise<void>((resolve) => {
      setTimeout(resolve, SHUTDOWN_GRACE_MS);
    }),
  ]);
  await closeDatabase();
  process.exit(exitCode);
}

/**
 * Boots the server: runs startup dependency checks, seeds the development
 * tenant outside production, configures storage CORS, and starts listening.
 * Aborts with exit code 1 if any startup check fails.
 */
export async function bootstrap(): Promise<void> {
  // 0. Verify required remote services are reachable before using them
  const checks = await runStartupChecks();
  const failures = checks.filter((check) => !check.ok);
  if (failures.length > 0) {
    console.error('[zen-server] Startup aborted: required services are unavailable.');
    for (const failure of failures) {
      console.error(`[zen-server]   - ${failure.label} (${failure.target}): ${failure.error}`);
    }
    console.error(
      '[zen-server] Start the unavailable services or correct the configuration, then restart.'
    );
    await shutdown(undefined, 1);
  }

  // 1. Ensure default tenant and API key exist for local dev
  if (process.env.NODE_ENV !== 'production') {
    const devAuth = await ensureDefaultTenant();
    if (devAuth.apiKey) {
      console.warn(
        '[zen-server] Development mode: default development API keys were seeded and are printed below. Set NODE_ENV=production to disable this.'
      );
      console.log(
        `[zen-server] Ready. Tenant: ${devAuth.tenantId}, Project: ${devAuth.projectId}, API Key: ${devAuth.apiKey}, Admin Key (read-only): ${devAuth.adminApiKey}`
      );
    }
  }

  // 2. Configure storage CORS rules (usability was verified during startup checks)
  console.log(
    `[zen-server] Storage provider: ${storage.providerName} (bucket/container: ${storage.bucketOrContainerName})`
  );
  await storage.configureCors();

  // 3. Start server
  server = serve({ fetch: app.fetch, port: PORT }, () => {
    console.log(`[zen-server] Listening on http://localhost:${PORT}`);
  });
  server.on('error', (err) => {
    console.error(`[zen-server] Startup error: could not listen on port ${PORT}: ${err.message}`);
    void shutdown(undefined, 1);
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
