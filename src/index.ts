import { bootstrap, app } from './server.js';

export default app;

bootstrap().catch((err) => {
  console.error('[zen-server] Startup error:', err);
  process.exit(1);
});
