import type pg from 'pg';
import type { Actor } from '../auth.js';
import { pool, type Db } from '../db.js';
import { notFound } from '../errors.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE';
  total: string; // numeric arrives as text
  items: unknown[];
  drop_lat: number;
  drop_lng: number;
  request_hash: string;
  created_at: Date;
}

export const toOrderJson = (o: OrderRow) => ({
  id: o.id,
  status: o.status,
  total: Number(o.total),
  payment_status: o.payment_status,
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  items: o.items,
  drop_location: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at.toISOString(),
});

export async function findOrder(id: string, db: Db = pool): Promise<OrderRow> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/** Every writer locks the order row first, then a rider row. One order of locking, no deadlocks. */
export async function lockOrder(client: pg.PoolClient, id: string): Promise<OrderRow> {
  const { rows } = await client.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export const canSee = (order: OrderRow, actor: Actor) =>
  actor.role === 'admin' ||
  order.customer_id === actor.id ||
  order.restaurant_id === actor.id ||
  order.rider_id === actor.id;

/** 404 rather than 403, so strangers cannot probe which order ids exist. */
export async function findVisibleOrder(id: string, actor: Actor): Promise<OrderRow> {
  const order = await findOrder(id);
  if (!canSee(order, actor)) throw notFound('Order');
  return order;
}

export async function recordEvent(db: Db, orderId: string, type: string): Promise<void> {
  await db.query('INSERT INTO order_events (order_id, type) VALUES ($1, $2)', [orderId, type]);
}

export async function releaseSlot(db: Db, riderId: string): Promise<void> {
  await db.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

export async function cancelPendingOffers(client: pg.PoolClient, orderId: string): Promise<void> {
  const { rows } = await client.query<{ rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
    [orderId],
  );
  for (const row of rows) await releaseSlot(client, row.rider_id);
}
