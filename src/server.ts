import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ensureDefaultTenant, authMiddleware } from './services/auth.js';
import {
  createErrorHandler,
  flushLogger,
  logger,
  loggerConfig,
  requestLoggingMiddleware,
} from './services/logger.js';
import { runsRouter } from './routes/runs.js';
import { historyRouter } from './routes/history.js';
import { projectsRouter } from './routes/projects.js';
import { queryRouter } from './routes/query.js';
import { schemaRouter } from './routes/schema.js';
import { docsRouter } from './routes/docs.js';
import { sql } from './db/index.js';
import { storage } from './services/storage.js';
import { listenFailureHint } from './configMessages.js';
import { runStartupChecks } from './preflight.js';
import { formatStartupBanner, SERVER_VERSION } from './banner.js';
import type { Env } from './types.js';

export const app = new Hono<Env>();

// Global middlewares
if (loggerConfig.requests) {
  app.use('*', requestLoggingMiddleware(logger, { skipPaths: ['/health'] }));
}
app.use('*', cors());
app.onError(createErrorHandler(logger));

// Health check endpoint
app.get('/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Public OpenAPI docs: spec at /openapi.json, Swagger UI at /docs
app.route('/', docsRouter);

// Authenticated API routes
const api = new Hono<Env>();
api.use('*', authMiddleware);
api.route('/runs', runsRouter);
api.route('/history', historyRouter);
api.route('/projects', projectsRouter);
api.route('/query', queryRouter);
api.route('/schema', schemaRouter);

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
 * requests (bounded by a grace period), closes the database pool, flushes
 * buffered logs, and exits.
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
    logger.info({ signal }, 'Shutdown signal received, draining requests.');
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
  await flushLogger();
  process.exit(exitCode);
}

/**
 * Boots the server: runs startup dependency checks, seeds the development
 * tenant outside production, configures storage CORS, and starts listening.
 * Aborts with exit code 1 if any startup check fails.
 */
export async function bootstrap(): Promise<void> {
  const bannerInfo = {
    version: SERVER_VERSION,
    port: PORT,
    storageProvider: storage.providerName,
    env: process.env.NODE_ENV || 'development',
  };
  if (loggerConfig.pretty) {
    console.log(formatStartupBanner(bannerInfo));
  } else {
    logger.info(bannerInfo, 'Starting zen-server');
  }

  // 0. Verify required remote services are reachable before using them
  const checks = await runStartupChecks();
  const failures = checks.filter((check) => !check.ok);
  if (failures.length > 0) {
    logger.error('Startup aborted: required services are unavailable.');
    for (const failure of failures) {
      logger.error(
        { label: failure.label, target: failure.target, error: failure.error },
        'Startup check failed'
      );
    }
    logger.error('Start the unavailable services or correct the configuration, then restart.');
    await shutdown(undefined, 1);
  }

  // 1. Ensure default tenant and API key exist for local dev
  if (process.env.NODE_ENV !== 'production') {
    const devAuth = await ensureDefaultTenant();
    if (devAuth.apiKey) {
      logger.warn(
        'Development mode: default development API keys were seeded. Set NODE_ENV=production to disable this.'
      );
      // Printed to stdout only (never to log files) so development credentials
      // are available for copy-paste without landing in log storage.
      console.log(
        `[zen-server] Ready. Tenant: ${devAuth.tenantId}, Project: ${devAuth.projectId}, API Key: ${devAuth.apiKey}, Admin Key (read-only): ${devAuth.adminApiKey}`
      );
    }
  }

  // 2. Configure storage CORS rules (usability was verified during startup checks)
  logger.info(
    { provider: storage.providerName, bucket: storage.bucketOrContainerName },
    'Storage provider configured'
  );
  await storage.configureCors();

  // 3. Start server
  server = serve({ fetch: app.fetch, port: PORT }, () => {
    logger.info({ port: PORT }, 'Listening');
  });
  server.on('error', (err) => {
    // Listen failures carry the errno code as a non-standard property.
    const code = (err as NodeJS.ErrnoException).code;
    const hint = listenFailureHint(code, PORT);
    if (hint !== undefined) {
      logger.error({ code, port: PORT }, hint);
    } else {
      logger.error({ err, port: PORT }, 'Startup error: could not listen');
    }
    void shutdown(undefined, 1);
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
