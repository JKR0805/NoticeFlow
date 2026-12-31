import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

// The repo-root .env (shared by api, worker and web) holds real credentials, so a demo never reads it. Real env vars win.
if (process.env.DEMO_MODE !== 'true') dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

const { demoModeEnabled } = await import('./modules/demo/config.js');
if (demoModeEnabled(process.env)) {
  const { startDemoServer } = await import('./modules/demo/server.js');
  await startDemoServer();
} else {
  const { startPrivateServer } = await import('./privateServer.js');
  startPrivateServer();
}
