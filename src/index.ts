import { bootstrap, app, closeDatabase } from './server.js';
import { flushLogger, logger } from './services/logger.js';

export default app;

// Entry point: export the app (for embedding/testing) and start the server,
// converting any startup failure into a clean log entry and a non-zero exit.
bootstrap().catch(async (err) => {
  logger.error({ err }, 'Startup error');
  await closeDatabase();
  await flushLogger();
  process.exit(1);
});
