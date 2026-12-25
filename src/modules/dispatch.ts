import type pg from 'pg';
import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { AppError } from '../errors.js';
import { distanceKm, nearbyRiders, removeOfflineRiders, type Point } from '../geo.js';
import { consume, enqueue, type Job } from '../queue.js';
import { redis } from '../redis.js';
import { lockOrder, recordEvent, releaseSlot, type OrderRow } from './order-store.js';
import { announceOrder } from './tracking.js';

const RETRY_EXPIRED_AFTER = '2 minutes';
const BATCH_DROP_KM = 2;
const RETRY_SECONDS = 5;
const RETRY_FOR = '10 minutes';

export const enqueueDispatch = (orderId: string) => enqueue({ kind: 'dispatch', orderId });

/** Releases a timed-out offer and frees the rider's slot. Returns the order id if it expired one. */
export async function expireOffer(offerId: string): Promise<string | null> {
  const found = await pool.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  const orderId: string | undefined = found.rows[0]?.order_id;
  if (!orderId) return null;
  return tx(async (client) => {
    await lockOrder(client, orderId);
    const { rows } = await client.query(
      `UPDATE offers SET status = 'EXPIRED'
        WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp() RETURNING rider_id`,
      [offerId],
    );
    if (!rows[0]) return null;
    await releaseSlot(client, rows[0].rider_id);
    await recordEvent(client, orderId, 'OFFER_EXPIRED');
    return orderId;
  });
}

/** Riders already carrying a not-yet-picked-up order from the same kitchen, going the same way. */
async function batchCandidates(client: pg.PoolClient, order: OrderRow): Promise<Set<string>> {
  const { rows } = await client.query(
    `SELECT rider_id, drop_lat, drop_lng FROM orders
      WHERE restaurant_id = $1 AND status = 'READY' AND rider_id IS NOT NULL`,
    [order.restaurant_id],
  );
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  return new Set(
    rows
      .filter((r) => distanceKm({ lat: r.drop_lat, lng: r.drop_lng }, drop) <= BATCH_DROP_KM)
      .map((r) => r.rider_id as string),
  );
}

/** Surge: widen the search when many orders are waiting. */
async function searchRadiusKm(): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`);
  return config.dispatchRadiusKm * (rows[0].n > 50 ? 1.5 : 1);
}

/** Offers a READY order to one rider. Safe to run any number of times, in parallel. */
export async function dispatchOrder(orderId: string): Promise<{ offerId: string; riderId: string } | null> {
  const { rows } = await pool.query(
    'SELECT u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id WHERE o.id = $1',
    [orderId],
  );
  if (!rows[0]) return null;
  const nearby = await nearbyRiders(rows[0] as Point, await searchRadiusKm());
  if (!nearby.length) return null;

  const offer = await tx(async (client) => {
    const order = await lockOrder(client, orderId);
    if (order.status !== 'READY' || order.rider_id) return null;
    const pending = await client.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pending.rowCount) return null;

    const tried = await client.query(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - $2::interval`,
      [orderId, RETRY_EXPIRED_AFTER],
    );
    const skip = new Set(tried.rows.map((r) => r.rider_id));
    const batch = await batchCandidates(client, order);
    // Batch riders first, then nearest first (sort is stable).
    const candidates = nearby
      .filter((r) => !skip.has(r.id))
      .sort((a, b) => Number(batch.has(b.id)) - Number(batch.has(a.id)));

    for (const rider of candidates) {
      // The offer reserves a slot, so a rider can never be offered beyond capacity.
      const reserved = await client.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
      if (!reserved.rowCount) continue;
      const inserted = await client.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
        [orderId, rider.id, config.offerTtlSeconds],
      );
      await recordEvent(client, orderId, 'OFFERED');
      return { offerId: inserted.rows[0].id as string, riderId: rider.id };
    }
    return null;
  });

  if (offer) await enqueue({ kind: 'expire', offerId: offer.offerId }, config.offerTtlSeconds + 1);
  return offer;
}

export async function acceptOffer(riderId: string, offerId: string): Promise<string> {
  const found = await pool.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  const orderId: string | undefined = found.rows[0]?.order_id;
  if (!orderId) throw new AppError(404, 'NOT_FOUND', 'Offer not found');

  await tx(async (client) => {
    const order = await lockOrder(client, orderId);
    const { rows } = await client.query(
      'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = rows[0];
    if (offer.status === 'ACCEPTED') return; // a retried accept is not an error
    if (offer.status === 'EXPIRED' || offer.late) {
      throw new AppError(409, 'OFFER_EXPIRED', 'This offer timed out and may have gone to another rider');
    }
    if (offer.status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      throw new AppError(409, 'OFFER_UNAVAILABLE', 'This order is no longer available');
    }
    await client.query(`UPDATE offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);
    await client.query('UPDATE orders SET rider_id = $1 WHERE id = $2', [riderId, orderId]);
    await recordEvent(client, orderId, 'RIDER_ASSIGNED');
  });

  await announceOrder(orderId);
  return orderId;
}

/** Safety net: Postgres is the truth, so a lost queue job can never strand an order. */
export async function sweep(): Promise<void> {
  await removeOfflineRiders();
  const stale = await pool.query(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() LIMIT 500`,
  );
  for (const row of stale.rows) {
    const orderId = await expireOffer(row.id);
    if (orderId) await enqueueDispatch(orderId);
  }
  const waiting = await pool.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.created_at LIMIT 500`,
  );
  for (const row of waiting.rows) await enqueueDispatch(row.id);
}

/** No sweeper timer on Vercel, so an order that found no rider queues its own next try. */
async function retryLater(orderId: string): Promise<void> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM orders o WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        AND EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.type = 'READY' AND e.at > now() - $2::interval)`,
    [orderId, RETRY_FOR],
  );
  if (!rowCount) return;
  // One retry chain per order, however many jobs asked.
  const first = await redis.set(`retry:${orderId}`, '1', 'EX', RETRY_SECONDS - 1, 'NX');
  if (first) await enqueue({ kind: 'dispatch', orderId }, RETRY_SECONDS);
}

export async function handleJob(job: Job): Promise<void> {
  if (job.kind === 'expire') {
    const orderId = await expireOffer(job.offerId);
    if (orderId) await enqueueDispatch(orderId);
  } else if (!(await dispatchOrder(job.orderId)) && config.serverless) {
    await retryLater(job.orderId);
  }
}

/** Backstop on Vercel: rider pings trigger the sweep, at most once per interval. */
export async function sweepIfDue(): Promise<void> {
  if (await redis.set('sweep:lock', '1', 'PX', config.sweepMs, 'NX')) await sweep();
}

export function startDispatchWorker(): () => Promise<void> {
  const stopConsumer = consume(handleJob);
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweep()
      .catch((err) => console.error('sweep failed', err))
      .finally(() => (running = false));
  }, config.sweepMs);

  return async () => {
    clearInterval(timer);
    await stopConsumer();
  };
}
