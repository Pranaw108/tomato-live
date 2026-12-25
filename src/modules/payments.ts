import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { tx } from '../db.js';
import { AppError } from '../errors.js';
import { lockOrder, recordEvent } from './order-store.js';

const TOLERANCE_SECONDS = 300;

export const sign = (timestamp: number, rawBody: string, secret = config.webhookSecret) =>
  `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;

export function verifySignature(header: string, rawBody: string, nowSeconds = Date.now() / 1000): void {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header);
  if (!match) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  const timestamp = Number(match[1]);
  const expected = Buffer.from(sign(timestamp, rawBody).split('v1=')[1]!, 'hex');
  if (!timingSafeEqual(expected, Buffer.from(match[2]!, 'hex'))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
  }
  if (Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp is too old');
  }
}

interface PaymentEvent {
  id: string;
  type: string;
  data: { order_id: string; amount: number };
}

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // The signature covers the exact bytes, so this route keeps the raw body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => done(null, body));

  app.post<{ Body: string }>(
    '/api/payments/webhook',
    {
      schema: {
        tags: ['payments'],
        summary: 'Signed payment webhook (X-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.rawBody">)',
      },
    },
    async (request) => {
      const raw = request.body ?? '';
      verifySignature(String(request.headers['x-signature'] ?? ''), raw);

      let event: PaymentEvent;
      try {
        event = JSON.parse(raw) as PaymentEvent;
      } catch {
        throw new AppError(400, 'VALIDATION_ERROR', 'Body is not valid JSON');
      }
      const { id, type, data } = event;
      if (typeof id !== 'string' || typeof type !== 'string') {
        throw new AppError(400, 'VALIDATION_ERROR', 'id and type are required');
      }
      if (type !== 'payment.succeeded') return { received: true, ignored: true };
      if (!/^[0-9a-f-]{36}$/i.test(data?.order_id ?? '') || typeof data.amount !== 'number') {
        throw new AppError(400, 'VALIDATION_ERROR', 'data.order_id and data.amount are required');
      }

      // Event record and order change commit together, or not at all.
      await tx(async (client) => {
        const order = await lockOrder(client, data.order_id);
        const inserted = await client.query(
          'INSERT INTO payment_events (id, order_id, amount) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
          [id, data.order_id, data.amount],
        );
        if (!inserted.rowCount) throw new AppError(409, 'DUPLICATE_EVENT', 'This event was already processed');
        if (Math.abs(Number(order.total) - data.amount) > 0.005) {
          throw new AppError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
        }
        if (order.payment_status !== 'PENDING') return;
        await client.query('UPDATE orders SET payment_status = $2 WHERE id = $1', [
          order.id,
          order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID',
        ]);
        await recordEvent(client, order.id, 'PAID');
      });
      return { received: true };
    },
  );
}
