import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { ensureAdmin } from './modules/accounts.js';
import { startDispatchWorker } from './modules/dispatch.js';
import { redis } from './redis.js';

await migrate();
await ensureAdmin();
const app = await buildApp({ logger: process.env.LOG === 'true' });
const stopWorker = startDispatchWorker();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Tomato Live on :${config.port} (docs at /docs)`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await stopWorker();
    await pool.end();
    redis.disconnect();
    process.exit(0);
  });
}
