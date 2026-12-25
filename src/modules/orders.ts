import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { requireRole, type Actor } from '../auth.js';
import { pool, tx } from '../db.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { enqueueDispatch } from './dispatch.js';
import {
  canSee, cancelPendingOffers, findVisibleOrder, lockOrder, recordEvent, releaseSlot, toOrderJson, type OrderRow,
} from './order-store.js';
import { announceOrder, orderEta } from './tracking.js';

type Status = OrderRow['status'];

/** Every legal move, and who may make it. */
const TRANSITIONS: Record<Status, Partial<Record<Status, Actor['role'][]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export async function changeStatus(orderId: string, to: Status, actor: Actor): Promise<OrderRow> {
  const updated = await tx(async (client) => {
    const order = await lockOrder(client, orderId);
    if (!canSee(order, actor)) throw notFound('Order');
    if (order.status === to) return { order, changed: false }; // retries are harmless

    const allowed = TRANSITIONS[order.status][to];
    if (!allowed) throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move an order from ${order.status} to ${to}`);
    if (!allowed.includes(actor.role)) throw forbidden();
    if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
    }
    if (to === 'PICKED_UP' && !order.rider_id) {
      throw new AppError(409, 'NO_RIDER', 'No rider has accepted this order yet');
    }
    if (to === 'CANCELLED') await cancelPendingOffers(client, orderId);
    if ((to === 'CANCELLED' || to === 'DELIVERED') && order.rider_id) await releaseSlot(client, order.rider_id);

    const { rows } = await client.query<OrderRow>(
      `UPDATE orders SET status = $2,
              payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_DUE' ELSE payment_status END
        WHERE id = $1 RETURNING *`,
      [orderId, to],
    );
    await recordEvent(client, orderId, to);
    return { order: rows[0]!, changed: true };
  });

  // Side effects run only after the commit.
  if (updated.changed) {
    await announceOrder(orderId);
    if (to === 'READY') await enqueueDispatch(orderId);
  }
  return updated.order;
}

interface Item {
  name?: string;
  qty?: number;
  quantity?: number;
  price?: number;
}
interface NewOrder {
  restaurant_id: string;
  items?: Item[];
  total?: number;
  amount?: number;
  drop_location?: { lat: number; lng: number };
}

const DEFAULT_PRICE = 100;

export const orderTotal = (body: NewOrder) => {
  if (body.total ?? body.amount) return (body.total ?? body.amount)!;
  const sum = (body.items ?? []).reduce((s, i) => s + (i.price ?? DEFAULT_PRICE) * (i.qty ?? i.quantity ?? 1), 0);
  return Math.round((sum || DEFAULT_PRICE) * 100) / 100;
};

const point = {
  type: 'object',
  required: ['lat', 'lng'],
  properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
};
const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } };
const security = [{ bearerAuth: [] }];

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: NewOrder; Headers: { 'idempotency-key': string } }>(
    '/api/orders',
    {
      preValidation: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Create an order (safe to retry with the same Idempotency-Key)',
        security,
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            items: {
              type: 'array',
              maxItems: 50,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', maxLength: 100 },
                  qty: { type: 'integer', minimum: 1, maximum: 100 },
                  quantity: { type: 'integer', minimum: 1, maximum: 100 },
                  price: { type: 'number', exclusiveMinimum: 0, maximum: 1_000_000 },
                },
              },
            },
            total: { type: 'number', exclusiveMinimum: 0, maximum: 10_000_000 },
            amount: { type: 'number', exclusiveMinimum: 0, maximum: 10_000_000 },
            drop_location: point,
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body;
      const key = request.headers['idempotency-key'];
      const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

      const restaurant = await pool.query(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [body.restaurant_id]);
      if (!restaurant.rows[0]) throw notFound('Restaurant');
      const drop = body.drop_location ?? {
        lat: restaurant.rows[0].lat + 0.01,
        lng: restaurant.rows[0].lng + 0.01,
      };

      const order = await tx(async (client) => {
        const inserted = await client.query<OrderRow>(
          `INSERT INTO orders (customer_id, restaurant_id, total, items, drop_lat, drop_lng, idempotency_key, request_hash)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
          [request.user.id, body.restaurant_id, orderTotal(body), JSON.stringify(body.items ?? []), drop.lat, drop.lng, key, hash],
        );
        if (inserted.rows[0]) await recordEvent(client, inserted.rows[0].id, 'PLACED');
        return inserted.rows[0];
      });
      if (order) return reply.code(201).send(toOrderJson(order));

      const { rows } = await pool.query<OrderRow>(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
        [request.user.id, key],
      );
      if (rows[0]!.request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request');
      }
      return reply.code(200).header('idempotent-replay', 'true').send(toOrderJson(rows[0]!));
    },
  );

  app.post<{ Params: { id: string }; Body: { status: Status } }>(
    '/api/orders/:id/status',
    {
      preValidation: requireRole('customer', 'restaurant', 'rider', 'admin'),
      schema: {
        tags: ['orders'],
        summary: 'Move an order through its state machine',
        security,
        params: uuidParam,
        body: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string', enum: Object.keys(TRANSITIONS) } },
        },
      },
    },
    async (request) => toOrderJson(await changeStatus(request.params.id, request.body.status, request.user)),
  );

  app.get<{ Params: { id: string } }>(
    '/api/orders/:id',
    { preValidation: requireRole(), schema: { tags: ['orders'], security, params: uuidParam } },
    async (request) => {
      const order = await findVisibleOrder(request.params.id, request.user);
      return { ...toOrderJson(order), eta_seconds: await orderEta(order.id, order.rider_id) };
    },
  );
}
