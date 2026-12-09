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

export async function bootstrap(): Promise<void> {
  // 1. Ensure default tenant and API key exist for local dev
  if (process.env.NODE_ENV !== 'production') {
    const devAuth = await ensureDefaultTenant();
    if (devAuth.apiKey) {
      console.log(
        `[zen-server] Ready. Tenant: ${devAuth.tenantId}, Project: ${devAuth.projectId}, API Key: ${devAuth.apiKey}, Admin Key (read-only): ${devAuth.adminApiKey}`
      );
    }
  }

  // 2. Ensure cloud storage bucket / container exists
  console.log(
    `[zen-server] Storage provider: ${storage.providerName} (bucket/container: ${storage.bucketOrContainerName})`
  );
  await storage.ensureContainerExists();

  // 3. Start server
  serve({
    fetch: app.fetch,
    port: PORT,
  });
  console.log(`[zen-server] Listening on http://localhost:${PORT}`);
}

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[zen-server] ${signal} received, shutting down.`);
  await sql.end();
  process.exit(0);
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown(signal);
  });
}
