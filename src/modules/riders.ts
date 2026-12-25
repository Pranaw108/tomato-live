import { waitUntil } from '@vercel/functions';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole } from '../auth.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { forbidden } from '../errors.js';
import { saveLocation } from '../geo.js';
import { acceptOffer, sweepIfDue } from './dispatch.js';
import { findOrder, toOrderJson } from './order-store.js';
import { announceLocation } from './tracking.js';

const security = [{ bearerAuth: [] }];
const uuid = { type: 'string', format: 'uuid' };

function assertSelf(request: FastifyRequest<{ Params: { id: string } }>): string {
  if (request.params.id !== request.user.id) throw forbidden();
  return request.user.id;
}

export async function riderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string }; Body: { lat: number; lng: number } }>(
    '/api/riders/:id/location',
    {
      preValidation: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Location ping (send every 5 seconds; silent for 60s means offline)',
        security,
        params: { type: 'object', properties: { id: uuid } },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            // Redis GEO cannot index beyond ±85.05 degrees of latitude.
            lat: { type: 'number', minimum: -85, maximum: 85 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
      },
    },
    async (request) => {
      const riderId = assertSelf(request);
      await saveLocation(riderId, request.body);
      await announceLocation(riderId, request.body);
      // Runs after the response, so dispatch work never delays the ping.
      if (config.serverless) waitUntil(sweepIfDue().catch((err) => request.log.error({ err }, 'sweep failed')));
      return { ok: true };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    { preValidation: requireRole('rider'), schema: { tags: ['riders'], security, params: { type: 'object', properties: { id: uuid } } } },
    async (request) => {
      const { rows } = await pool.query(
        `SELECT id AS offer_id, order_id, expires_at FROM offers
          WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
        [assertSelf(request)],
      );
      return { offers: rows };
    },
  );

  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preValidation: requireRole('rider'),
      schema: { tags: ['riders'], security, params: { type: 'object', properties: { id: uuid, offerId: uuid } } },
    },
    async (request) => {
      const orderId = await acceptOffer(assertSelf(request), request.params.offerId);
      return { accepted: true, order: toOrderJson(await findOrder(orderId)) };
    },
  );
}
