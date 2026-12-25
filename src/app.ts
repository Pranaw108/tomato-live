import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify from 'fastify';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { accountRoutes } from './modules/accounts.js';
import { orderRoutes } from './modules/orders.js';
import { paymentRoutes } from './modules/payments.js';
import { riderRoutes } from './modules/riders.js';
import { supportRoutes } from './modules/support.js';
import { trackingRoutes } from './modules/tracking.js';
import { redis } from './redis.js';

const errorBody = (code: string, message: string, details?: unknown) => ({ error: { code, message, details } });

export async function buildApp(options: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: options.logger ? { redact: ['req.headers.authorization', 'req.url'] } : false,
    bodyLimit: 64 * 1024,
    trustProxy: true,
    forceCloseConnections: true,
  });

  // One error shape for every failure.
  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (err instanceof AppError) return reply.code(err.statusCode).send(errorBody(err.code, err.message, err.details));
    if (err.validation) return reply.code(400).send(errorBody('VALIDATION_ERROR', err.message, err.validation));
    if (err.statusCode === 429) return reply.code(429).send(errorBody('RATE_LIMITED', err.message));
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send(errorBody('BAD_REQUEST', err.message));
    console.error(request.method, request.routeOptions.url, err);
    return reply.code(500).send(errorBody('INTERNAL_ERROR', 'Something went wrong'));
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(errorBody('NOT_FOUND', 'Route not found')));

  await app.register(cors, { origin: true });
  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '24h' } });
  await app.register(rateLimit, {
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    // Per caller: a load test from one machine uses many tokens.
    keyGenerator: (request) => request.headers.authorization ?? request.ip,
  });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', description: 'Order dispatch and live tracking', version: '1.0.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/', { schema: { hide: true } }, async (_request, reply) => reply.redirect('/docs'));
  app.get('/health', { schema: { tags: ['ops'] } }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });

  await app.register(accountRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  return app;
}
