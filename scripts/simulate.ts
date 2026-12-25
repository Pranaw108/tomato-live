/** Load test over HTTP: moving riders, a stream of paid orders, and a double-assignment check. */
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const DURATION_S = Number(process.env.DURATION_S ?? 120);
const CENTRE = { lat: 12.9716, lng: 77.5946 };

type Actor = { id: string; token: string; capacity?: number };

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function must(...args: Parameters<typeof api>) {
  const res = await api(...args);
  if (res.status >= 300) throw new Error(`${args[0]} ${args[1]} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const actors = await must('POST', '/api/eval/actors', undefined, {
  riders: RIDERS, restaurants: 20, customers: 50, near: CENTRE, rider_capacity: 2,
});

const assigned = new Map<string, string>(); // order -> rider
const carrying = new Map<string, number>();
const readyAt = new Map<string, number>();
const waits: number[] = [];
// Orders placed by this run. Leftovers from earlier runs are still delivered and checked, but not counted.
const mine = new Set<string>();
const problems: string[] = [];
let delivered = 0;
let done = false;

async function ride(rider: Actor) {
  const at = { lat: CENTRE.lat + (Math.random() - 0.5) * 0.02, lng: CENTRE.lng + (Math.random() - 0.5) * 0.02 };
  let lastPing = 0;
  while (!done) {
    // One failed request must not take the rider offline for the rest of the run.
    try {
    if (Date.now() - lastPing >= 5000) {
      at.lat += (Math.random() - 0.5) * 0.0005;
      at.lng += (Math.random() - 0.5) * 0.0005;
      await must('POST', `/api/riders/${rider.id}/location`, rider.token, at);
      lastPing = Date.now();
    }
    const { offers } = await must('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of offers) {
      const res = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token, {});
      if (res.status !== 200) continue;
      const other = assigned.get(offer.order_id);
      if (other && other !== rider.id) problems.push(`order ${offer.order_id} assigned twice`);
      assigned.set(offer.order_id, rider.id);
      const load = (carrying.get(rider.id) ?? 0) + 1;
      carrying.set(rider.id, load);
      if (load > 2) problems.push(`rider ${rider.id} carries ${load}`);
      if (mine.has(offer.order_id)) waits.push(Date.now() - readyAt.get(offer.order_id)!);
      void deliver(rider, offer.order_id).catch(fail);
    }
    } catch (err) {
      fail(err as Error);
    }
    await sleep(1000);
  }
}

async function deliver(rider: Actor, orderId: string) {
  await sleep(3000 + Math.random() * 4000);
  await must('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'PICKED_UP' });
  await sleep(4000 + Math.random() * 6000);
  // Decrement first: the server frees the slot before we hear back.
  carrying.set(rider.id, carrying.get(rider.id)! - 1);
  await must('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'DELIVERED' });
  if (mine.has(orderId)) delivered++;
}

async function placeOrder(i: number) {
  const customer: Actor = actors.customers[i % actors.customers.length];
  const restaurant: Actor = actors.restaurants[i % actors.restaurants.length];
  const order = await must('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, total: 250 }, { 'idempotency-key': randomUUID() });
  mine.add(order.id);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await must('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${v1}` });
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  readyAt.set(order.id, Date.now());
  await must('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
}

function fail(err: Error) {
  const cause = (err.cause as { code?: string } | undefined)?.code;
  problems.push(cause ? `${err.message} (${cause})` : err.message);
}
const loops = (actors.riders as Actor[]).map((r) => ride(r).catch(fail));
await sleep(2000);
console.log(`${RIDERS} riders online. Placing ${ORDERS} orders over ${DURATION_S}s...`);

const placing: Promise<unknown>[] = [];
for (let i = 0; i < ORDERS; i++) {
  placing.push(placeOrder(i).catch(fail));
  await sleep((DURATION_S * 1000) / ORDERS);
}
await Promise.all(placing);

const deadline = Date.now() + 180_000;
while (delivered < ORDERS && Date.now() < deadline) await sleep(1000);
done = true;
await Promise.all(loops);

waits.sort((a, b) => a - b);
const pct = (p: number) => ((waits[Math.floor((waits.length - 1) * p)] ?? 0) / 1000).toFixed(1);
const mineAssigned = [...mine].filter((id) => assigned.has(id)).length;
console.log(`assigned ${mineAssigned}/${ORDERS}, delivered ${delivered}/${ORDERS}`);
console.log(`ready -> accepted: p50 ${pct(0.5)}s, p95 ${pct(0.95)}s`);
console.log(`problems: ${problems.length}`);
const kinds = new Map<string, number>();
for (const p of problems) {
  const kind = p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id');
  kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
}
for (const [kind, n] of [...kinds].slice(0, 10)) console.log(`   ${n} x ${kind}`);
process.exit(problems.length || delivered < ORDERS ? 1 : 0);
