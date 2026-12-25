import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import { requireRole } from '../auth.js';
import { pool } from '../db.js';
import { AppError } from '../errors.js';
import { distanceKm, riderLocation, type Point } from '../geo.js';
import { createRedis, redis } from '../redis.js';
import { findVisibleOrder } from './order-store.js';

const channel = (orderId: string) => `order:${orderId}`;
const riderOrdersKey = (riderId: string) => `rider:${riderId}:orders`;
const tripKey = (orderId: string) => `trip:${orderId}`;

const ROAD_FACTOR = 1.3; // roads are longer than the straight line
const SPEED_KMPH = 22;
const PREP_SECONDS = 15 * 60;
const travelSeconds = (a: Point, b: Point) => ((distanceKm(a, b) * ROAD_FACTOR) / SPEED_KMPH) * 3600;

interface Trip {
  status: string;
  pickup: Point;
  drop: Point;
  createdAt: number;
}

async function loadTrip(orderId: string): Promise<Trip | null> {
  const cached = await redis.get(tripKey(orderId));
  if (cached) return JSON.parse(cached) as Trip;
  const { rows } = await pool.query(
    `SELECT o.status, o.drop_lat, o.drop_lng, o.created_at, r.lat, r.lng
       FROM orders o JOIN users r ON r.id = o.restaurant_id WHERE o.id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row) return null;
  const trip: Trip = {
    status: row.status,
    pickup: { lat: row.lat, lng: row.lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    createdAt: row.created_at.getTime(),
  };
  await redis.set(tripKey(orderId), JSON.stringify(trip), 'EX', 3600);
  return trip;
}

/** Seconds until delivery, or null when the order is finished. */
export function etaSeconds(trip: Trip, rider: Point | null): number | null {
  if (trip.status === 'DELIVERED' || trip.status === 'CANCELLED') return null;
  if (trip.status === 'PICKED_UP') return Math.round(travelSeconds(rider ?? trip.pickup, trip.drop));
  const prep = trip.status === 'READY' ? 0 : Math.max(60, PREP_SECONDS - (Date.now() - trip.createdAt) / 1000);
  const toPickup = rider ? travelSeconds(rider, trip.pickup) : 5 * 60;
  return Math.round(Math.max(prep, toPickup) + travelSeconds(trip.pickup, trip.drop));
}

export async function orderEta(orderId: string, riderId: string | null): Promise<number | null> {
  const trip = await loadTrip(orderId);
  return trip ? etaSeconds(trip, riderId ? await riderLocation(riderId) : null) : null;
}

const publish = (orderId: string, event: string, data: object) =>
  redis.publish(channel(orderId), JSON.stringify({ event, data }));

/** Call after a committed change to status or rider. */
export async function announceOrder(orderId: string): Promise<void> {
  const { rows } = await pool.query('SELECT status, rider_id FROM orders WHERE id = $1', [orderId]);
  const order = rows[0];
  if (!order) return;
  await redis.del(tripKey(orderId));
  if (order.rider_id) {
    const finished = order.status === 'DELIVERED' || order.status === 'CANCELLED';
    if (finished) await redis.srem(riderOrdersKey(order.rider_id), orderId);
    else await redis.sadd(riderOrdersKey(order.rider_id), orderId);
  }
  await publish(orderId, 'status', {
    order_id: orderId,
    status: order.status,
    rider_id: order.rider_id,
    eta_seconds: await orderEta(orderId, order.rider_id),
  });
}

export async function announceLocation(riderId: string, at: Point): Promise<void> {
  const orderIds = await redis.smembers(riderOrdersKey(riderId));
  for (const orderId of orderIds) {
    const trip = await loadTrip(orderId);
    if (!trip) continue;
    await publish(orderId, 'location', {
      order_id: orderId,
      rider_id: riderId,
      lat: at.lat,
      lng: at.lng,
      eta_seconds: etaSeconds(trip, at),
      at: new Date().toISOString(),
    });
  }
}

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  // One Redis subscriber shared by every open stream.
  const subscriber = createRedis();
  const streams = new Map<string, Set<ServerResponse>>();

  subscriber.on('message', (name: string, raw: string) => {
    const { event, data } = JSON.parse(raw) as { event: string; data: object };
    for (const res of streams.get(name) ?? []) send(res, event, data);
  });

  const heartbeat = setInterval(() => {
    for (const set of streams.values()) for (const res of set) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref();

  app.addHook('preClose', async () => {
    clearInterval(heartbeat);
    for (const set of streams.values()) for (const res of set) res.end();
    subscriber.disconnect();
  });

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Live order updates (Server-Sent Events: snapshot, status, location)',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
        querystring: { type: 'object', properties: { token: { type: 'string' } } },
      },
      preValidation: async (request, reply) => {
        // Browsers' EventSource cannot set headers, so a query token is accepted here only.
        const { token } = request.query as { token?: string };
        if (token) request.headers.authorization = `Bearer ${token}`;
        await requireRole()(request, reply);
      },
    },
    async (request, reply) => {
      const order = await findVisibleOrder(request.params.id, request.user);
      const name = channel(order.id);
      if (request.raw.destroyed) throw new AppError(400, 'CONNECTION_CLOSED', 'Connection closed');

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });

      const set = streams.get(name) ?? new Set<ServerResponse>();
      streams.set(name, set);
      set.add(res);
      request.raw.on('close', () => {
        set.delete(res);
        if (!set.size && streams.get(name) === set) {
          streams.delete(name);
          void subscriber.unsubscribe(name);
        }
      });
      await subscriber.subscribe(name);

      // Read after subscribing, so no change can slip between snapshot and stream.
      const fresh = await findVisibleOrder(order.id, request.user);
      const location = fresh.rider_id ? await riderLocation(fresh.rider_id) : null;
      send(res, 'snapshot', {
        order_id: fresh.id,
        status: fresh.status,
        rider_id: fresh.rider_id,
        location,
        eta_seconds: await orderEta(fresh.id, fresh.rider_id),
      });
    },
  );
}

function send(res: ServerResponse, event: string, data: object): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
