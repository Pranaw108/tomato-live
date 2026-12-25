import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn(async () => ({ messageId: 'm' })));
vi.mock('@vercel/queue', () => ({ send }));

import { config } from '../src/config.js';
import { migrate, pool } from '../src/db.js';
import { createUser } from '../src/modules/accounts.js';
import { handleJob } from '../src/modules/dispatch.js';
import { redis } from '../src/redis.js';

beforeAll(async () => {
  await migrate();
  await redis.flushdb();
  config.serverless = true;
});
afterAll(async () => {
  config.serverless = false;
  await pool.end();
  redis.disconnect();
});

it('queues one delayed retry when no rider is free on Vercel', async () => {
  const base = { email: null, passwordHash: null, lat: 12.97, lng: 77.59 };
  const customer = await createUser({ ...base, role: 'customer', name: 'c' });
  const restaurant = await createUser({ ...base, role: 'restaurant', name: 'r' });
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, restaurant_id, status, total, drop_lat, drop_lng, idempotency_key, request_hash)
     VALUES ($1,$2,'READY',100,12.98,77.6,'k','h') RETURNING id`,
    [customer, restaurant],
  );
  const orderId = rows[0].id as string;
  await pool.query(`INSERT INTO order_events (order_id, type) VALUES ($1, 'READY')`, [orderId]);

  await Promise.all([handleJob({ kind: 'dispatch', orderId }), handleJob({ kind: 'dispatch', orderId })]);

  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('dispatch', { kind: 'dispatch', orderId }, { delaySeconds: 5 });
});
