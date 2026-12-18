import { bootstrap, app, closeDatabase } from './server.js';

export default app;

// Entry point: export the app (for embedding/testing) and start the server,
// converting any startup failure into a clean message and a non-zero exit.
bootstrap().catch(async (err) => {
  console.error('[zen-server] Startup error:', err instanceof Error ? err.message : err);
  if (process.env.NODE_ENV !== 'production') {
    console.error(err);
  }
  await closeDatabase();
  process.exit(1);
});
