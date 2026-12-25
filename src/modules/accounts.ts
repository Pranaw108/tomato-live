import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { hashPassword, verifyPassword, type Actor, type Role } from '../auth.js';
import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { AppError } from '../errors.js';

interface NewUser {
  role: Role;
  name: string;
  email: string | null;
  passwordHash: string | null;
  lat?: number | undefined;
  lng?: number | undefined;
  capacity?: number | undefined;
}

export async function createUser(user: NewUser): Promise<string> {
  return tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [user.role, user.name, user.email, user.passwordHash, user.lat ?? null, user.lng ?? null],
    );
    if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    if (user.role === 'rider') {
      await client.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [rows[0].id, user.capacity ?? 2]);
    }
    return rows[0].id as string;
  });
}

export async function ensureAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

const credentials = {
  email: { type: 'string', format: 'email', maxLength: 200 },
  password: { type: 'string', minLength: 8, maxLength: 200 },
};
const location = {
  lat: { type: 'number', minimum: -85, maximum: 85 },
  lng: { type: 'number', minimum: -180, maximum: 180 },
};

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  const limit = { rateLimit: { max: 30, timeWindow: '1 minute' } };
  const tokenFor = (actor: Actor) => app.jwt.sign(actor);

  app.post<{ Body: { role: Role; name: string; email: string; password: string; lat?: number; lng?: number; capacity?: number } }>(
    '/api/auth/register',
    {
      config: limit,
      schema: {
        tags: ['auth'],
        body: {
          type: 'object',
          required: ['role', 'name', 'email', 'password'],
          properties: {
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            ...credentials,
            ...location,
            capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
          if: { properties: { role: { const: 'restaurant' } } },
          then: { required: ['lat', 'lng'] },
        },
      },
    },
    async (request, reply) => {
      const { role, name, email, password, lat, lng, capacity } = request.body;
      const id = await createUser({
        role, name, lat, lng, capacity,
        email: email.toLowerCase(),
        passwordHash: await hashPassword(password),
      });
      return reply.code(201).send({ id, role, token: tokenFor({ id, role }) });
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    '/api/auth/login',
    {
      config: limit,
      schema: { tags: ['auth'], body: { type: 'object', required: ['email', 'password'], properties: credentials } },
    },
    async (request) => {
      const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = $1', [
        request.body.email.toLowerCase(),
      ]);
      const user = rows[0];
      if (!user?.password_hash || !(await verifyPassword(request.body.password, user.password_hash))) {
        throw new AppError(401, 'BAD_CREDENTIALS', 'Email or password is wrong');
      }
      return { id: user.id, role: user.role, token: tokenFor({ id: user.id, role: user.role }) };
    },
  );

  if (!config.evalEnabled) return;

  app.post<{ Body: { riders?: number; restaurants?: number; customers?: number; near?: { lat: number; lng: number }; rider_capacity?: number } }>(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Test hook: create actors and tokens (only when EVAL_ENABLED=true)',
        body: {
          type: 'object',
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500 },
            restaurants: { type: 'integer', minimum: 0, maximum: 500 },
            customers: { type: 'integer', minimum: 0, maximum: 500 },
            near: { type: 'object', required: ['lat', 'lng'], properties: location },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request) => {
      const { near = { lat: 12.9716, lng: 77.5946 }, rider_capacity: capacity = 2 } = request.body;
      const jitter = () => (Math.random() - 0.5) * 0.005;
      const make = async (role: Role, count: number) => {
        const actors: { id: string; token: string }[] = [];
        for (let i = 0; i < count; i++) {
          const id = await createUser({
            role, capacity,
            name: `eval-${role}-${randomUUID().slice(0, 8)}`,
            email: null,
            passwordHash: null,
            lat: near.lat + jitter(),
            lng: near.lng + jitter(),
          });
          actors.push({ id, token: tokenFor({ id, role }) });
        }
        return actors;
      };
      const riders = await make('rider', request.body.riders ?? 0);
      return {
        riders: riders.map((r) => ({ ...r, capacity })),
        restaurants: await make('restaurant', request.body.restaurants ?? 0),
        customers: await make('customer', request.body.customers ?? 0),
      };
    },
  );
}
