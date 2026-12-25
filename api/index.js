// Vercel entry for the HTTP API. Built output comes from `npm run build`.
import { buildApp } from '../dist/app.js';
import { migrate } from '../dist/db.js';
import { ensureAdmin } from '../dist/modules/accounts.js';

let starting;

async function start() {
  await migrate();
  await ensureAdmin();
  const app = await buildApp();
  await app.ready();
  return app;
}

export default async function handler(req, res) {
  // A failed cold start is retried by the next request.
  starting ??= start().catch((err) => {
    starting = undefined;
    throw err;
  });
  const app = await starting;
  app.server.emit('request', req, res);
}
