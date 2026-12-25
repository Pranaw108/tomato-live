import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { migrate, pool } from '../src/db.js';
import { startDispatchWorker, dispatchOrder, expireOffer } from '../src/modules/dispatch.js';
import { sign } from '../src/modules/payments.js';
import { redis } from '../src/redis.js';

let app: Awaited<ReturnType<typeof buildApp>>;
const NEAR = { lat: 12.9716, lng: 77.5946 };
type Person = { id: string; token: string };

beforeAll(async () => {
  await migrate();
  app = await buildApp();
  await app.ready();
});
beforeEach(async () => {
  await pool.query('TRUNCATE payment_events, order_events, offers, orders, riders, users CASCADE');
  await redis.flushdb();
});
afterAll(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
});

const auth = (p: Person) => ({ authorization: `Bearer ${p.token}` });
const post = (url: string, who: Person, payload: object = {}, headers: object = {}) =>
  app.inject({ method: 'POST', url, headers: { ...auth(who), ...headers }, payload });
const get = (url: string, who: Person) => app.inject({ method: 'GET', url, headers: auth(who) });

async function actors(riders: number, capacity = 2) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders, restaurants: 1, customers: 1, near: NEAR, rider_capacity: capacity },
  });
  const body = res.json();
  const list = body.riders as Person[];
  await Promise.all(list.map((r) => post(`/api/riders/${r.id}/location`, r, NEAR)));
  return { riders: list, restaurant: body.restaurants[0] as Person, customer: body.customers[0] as Person };
}

const createOrder = (customer: Person, restaurant: Person, key: string = randomUUID(), extra: object = {}) =>
  post('/api/orders', customer, { restaurant_id: restaurant.id, total: 250, ...extra }, { 'idempotency-key': key });

function webhook(orderId: string, amount = 250, eventId: string = randomUUID(), at = Math.floor(Date.now() / 1000), secret?: string) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': sign(at, raw, secret) },
    payload: raw,
  });
}

async function readyOrder(customer: Person, restaurant: Person): Promise<string> {
  const id = (await createOrder(customer, restaurant)).json().id as string;
  await webhook(id);
  await post(`/api/orders/${id}/status`, restaurant, { status: 'ACCEPTED' });
  await post(`/api/orders/${id}/status`, restaurant, { status: 'READY' });
  return id;
}

const offersOf = async (rider: Person) =>
  (await get(`/api/riders/${rider.id}/offers`, rider)).json().offers as { offer_id: string; order_id: string }[];

const accept = (rider: Person, offerId: string) => post(`/api/riders/${rider.id}/offers/${offerId}/accept`, rider);

async function assertInvariants() {
  const over = await pool.query('SELECT id FROM riders WHERE load > capacity OR load < 0');
  const doubled = await pool.query(
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1`,
  );
  const carried = await pool.query(
    `SELECT r.id FROM riders r LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')
      GROUP BY r.id HAVING count(o.id) > r.capacity`,
  );
  expect([over.rowCount, doubled.rowCount, carried.rowCount]).toEqual([0, 0, 0]);
}

describe('orders', () => {
  it('returns the same order for a repeated Idempotency-Key, even in parallel', async () => {
    const { customer, restaurant } = await actors(0);
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => createOrder(customer, restaurant, key)));
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect((await createOrder(customer, restaurant, key, { total: 999 })).statusCode).toBe(422);
  });

  it('rejects illegal transitions, wrong roles and unpaid acceptance', async () => {
    const { customer, restaurant } = await actors(0);
    const id = (await createOrder(customer, restaurant)).json().id;
    const move = (who: Person, status: string) => post(`/api/orders/${id}/status`, who, { status });
    expect((await move(restaurant, 'ACCEPTED')).json().error.code).toBe('PAYMENT_REQUIRED');
    expect((await move(restaurant, 'DELIVERED')).json().error.code).toBe('ILLEGAL_TRANSITION');
    await webhook(id);
    expect((await move(customer, 'ACCEPTED')).statusCode).toBe(403);
    expect((await move(restaurant, 'ACCEPTED')).statusCode).toBe(200);
    expect((await move(customer, 'CANCELLED')).json().status).toBe('CANCELLED');
    expect((await move(restaurant, 'READY')).statusCode).toBe(409);
  });

  it('hides an order from other customers', async () => {
    const a = await actors(0);
    const b = await actors(0);
    const id = (await createOrder(a.customer, a.restaurant)).json().id;
    expect((await get(`/api/orders/${id}`, b.customer)).statusCode).toBe(404);
  });
});

describe('payment webhook', () => {
  it('rejects forged, stale, replayed and wrong-amount events', async () => {
    const { customer, restaurant } = await actors(0);
    const id = (await createOrder(customer, restaurant)).json().id;
    const now = Math.floor(Date.now() / 1000);
    expect((await webhook(id, 250, 'evt_forged', now, 'wrong-secret')).statusCode).toBe(401);
    expect((await webhook(id, 250, 'evt_old', now - 3600)).statusCode).toBe(401);
    expect((await webhook(id, 1, 'evt_cheap')).statusCode).toBe(422);
    expect((await webhook(id, 250, 'evt_ok')).statusCode).toBe(200);
    expect((await webhook(id, 250, 'evt_ok')).statusCode).toBe(409);
    expect((await get(`/api/orders/${id}`, customer)).json().payment_status).toBe('PAID');
  });
});

describe('dispatch', () => {
  it('never double-assigns or overloads under parallel dispatch and accepts', async () => {
    const { riders, customer, restaurant } = await actors(20);
    const ids: string[] = [];
    for (let i = 0; i < 80; i++) ids.push(await readyOrder(customer, restaurant));
    // Every order dispatched five times at once, more orders than the 40 slots available.
    await Promise.all(ids.flatMap((id) => Array.from({ length: 5 }, () => dispatchOrder(id))));
    const offers = (await Promise.all(riders.map(async (r) => ({ r, list: await offersOf(r) })))).flatMap(({ r, list }) =>
      list.map((o) => ({ r, o })),
    );
    expect(offers).toHaveLength(40);
    expect(new Set(offers.map(({ o }) => o.order_id)).size).toBe(40);
    const results = await Promise.all(offers.flatMap(({ r, o }) => [accept(r, o.offer_id), accept(r, o.offer_id)]));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    await assertInvariants();
  });

  it('moves to the next rider on timeout and refuses the late accept', async () => {
    const original = config.offerTtlSeconds;
    config.offerTtlSeconds = 1;
    try {
      const { riders, customer, restaurant } = await actors(2);
      const id = await readyOrder(customer, restaurant);
      const first = (await dispatchOrder(id))!;
      await new Promise((r) => setTimeout(r, 1200));
      const slow = riders.find((r) => r.id === first.riderId)!;
      expect((await accept(slow, first.offerId)).json().error.code).toBe('OFFER_EXPIRED');
      expect(await expireOffer(first.offerId)).toBe(id);
      const second = (await dispatchOrder(id))!;
      expect(second.riderId).not.toBe(first.riderId);
      expect((await accept(riders.find((r) => r.id === second.riderId)!, second.offerId)).statusCode).toBe(200);
      await assertInvariants();
    } finally {
      config.offerTtlSeconds = original;
    }
  });

  it('skips riders who have gone silent', async () => {
    const { riders, customer, restaurant } = await actors(1);
    await redis.zadd('riders:seen', Date.now() - 61_000, riders[0]!.id);
    expect(await dispatchOrder(await readyOrder(customer, restaurant))).toBeNull();
  });
});

describe('queue, tracking and support', () => {
  it('delivers an order end to end with live events', async () => {
    const stop = startDispatchWorker();
    const abort = new AbortController();
    try {
      await app.listen({ port: 0 }).catch(() => undefined);
      const { port } = app.server.address() as AddressInfo;
      const { riders, customer, restaurant } = await actors(1);
      const rider = riders[0]!;
      const id = await readyOrder(customer, restaurant);

      let stream = '';
      const res = await fetch(`http://127.0.0.1:${port}/api/orders/${id}/track`, { headers: auth(customer), signal: abort.signal });
      void (async () => {
        for await (const chunk of res.body!) stream += Buffer.from(chunk).toString();
      })().catch(() => undefined);

      await expect.poll(() => offersOf(rider), { timeout: 8000 }).toHaveLength(1);
      await accept(rider, (await offersOf(rider))[0]!.offer_id);
      await post(`/api/riders/${rider.id}/location`, rider, { lat: NEAR.lat + 0.001, lng: NEAR.lng });
      for (const status of ['PICKED_UP', 'DELIVERED']) {
        expect((await post(`/api/orders/${id}/status`, rider, { status })).statusCode).toBe(200);
      }
      await expect.poll(() => stream, { timeout: 5000 }).toContain('"status":"DELIVERED"');
      expect(stream).toContain('event: snapshot');
      expect(stream).toMatch(/event: location\ndata: .*"eta_seconds":\d+/);

      const answer = (await post('/api/support/ask', customer, { question: 'where is my order?' })).json();
      expect(answer.answer).toContain('has been delivered');
      await assertInvariants();
    } finally {
      abort.abort();
      await stop();
    }
  });
});
