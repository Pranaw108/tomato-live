# Tomato Live

Order dispatch and live tracking backend. Interactive API docs are at `/docs`.

**Stack:** Node 22+, TypeScript, Fastify, PostgreSQL, Redis (GEO, pub/sub, BullMQ).

**Live:** https://tomato-live-sigma.vercel.app (API docs at [/docs](https://tomato-live-sigma.vercel.app/docs))

## Run it

```bash
docker compose up --build          # API + Postgres + Redis on http://localhost:3000
```

Or for development:

```bash
docker run -d --name tomato-pg -e POSTGRES_PASSWORD=tomato -e POSTGRES_DB=tomato -p 127.0.0.1:55470:5432 postgres:18-alpine
docker run -d --name tomato-redis -p 127.0.0.1:56390:6379 redis:8-alpine
npm install
cp .env.example .env
npm run dev
```

The schema is created on startup.

## Test it

```bash
docker exec tomato-pg psql -U postgres -c 'CREATE DATABASE tomato_test'
npm test                           # integration tests, including dispatch races
npm run typecheck

# Load test against a running server with EVAL_ENABLED=true
BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=300 DURATION_S=120 npm run simulate
```

Measured on one developer laptop (100 moving riders, 300 orders in 2 minutes): 300 assigned and delivered,
0 double assignments, ready-to-accepted p50 0.7 s and p95 1.2 s.

## Architecture

```mermaid
flowchart LR
  C[Customer] -->|REST| API
  R[Rider] -->|ping / accept| API
  P[Payment provider] -->|signed webhook| API
  API --> PG[(Postgres: truth)]
  API -->|dispatch job| Q[[BullMQ]]
  Q --> W[Dispatch worker]
  W --> PG
  W --> G[(Redis GEO)]
  API --> G
  API -->|publish| PS((Redis pub/sub))
  PS -->|SSE| C
```

One deployable. Modules are in `src/modules`:

| File | Job |
|---|---|
| `accounts.ts` | register, login, eval test hook |
| `orders.ts` | idempotent creation, state machine |
| `dispatch.ts` | queue, worker, offers, accept, sweeper |
| `riders.ts` | location pings, offers, accept |
| `tracking.ts` | SSE stream and ETA |
| `payments.ts` | signed webhook |
| `support.ts` | grounded support answers, delay reasons |

## API

| Method and path | Who |
|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | anyone |
| `POST /api/orders` (header `Idempotency-Key`) | customer |
| `GET /api/orders/:id` | customer, restaurant, assigned rider, admin |
| `POST /api/orders/:id/status` | see the table below |
| `GET /api/orders/:id/track` (SSE) | same as `GET /api/orders/:id` |
| `POST /api/riders/:id/location` | that rider |
| `GET /api/riders/:id/offers`, `POST .../offers/:offerId/accept` | that rider |
| `POST /api/payments/webhook` | signed by the provider |
| `POST /api/support/ask` | customer, admin |
| `GET /api/ops/delays` | admin |

Errors always look like `{"error": {"code": "...", "message": "...", "details": ...}}`.

### State machine

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED (only when paid) | restaurant |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP (a rider must have accepted) | that rider |
| PICKED_UP | DELIVERED | that rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant |
| READY | CANCELLED | restaurant |

Admin may do any of these moves. Cancelling a paid order marks it `REFUND_DUE`. Anything else returns 409.

### Live tracking

`GET /api/orders/:id/track` with a bearer token, or `?token=` for browser `EventSource`.

| Event | When | Data |
|---|---|---|
| `snapshot` | on connect | status, rider, last location, ETA |
| `status` | status or rider changes | status, rider, ETA |
| `location` | each rider ping | lat, lng, ETA |

ETA = straight-line distance × 1.3 at 22 km/h, plus remaining preparation time (15 minutes by default).

## Design notes

### How is double assignment prevented?

Four layers, so no single bug can cause it:

1. Every change to an order first locks its row (`SELECT ... FOR UPDATE`).
2. An offer reserves a rider slot with `UPDATE riders SET load = load + 1 WHERE load < capacity`.
3. Unique indexes allow one `PENDING` and one `ACCEPTED` offer per order.
4. A `CHECK` constraint makes `load > capacity` impossible.

Locks are always taken order first, then rider, which avoids deadlocks. Correctness does not depend on the
queue: a job may run twice, or two servers may run at once.

### What if a rider accepts after the timeout?

They get `409 OFFER_EXPIRED`. The expiry time is compared inside the same transaction, using the database clock,
so this holds even if the expiry job is late. The slot is freed and the order goes to the next rider.
Riders already tried are skipped for 2 minutes, then become eligible again.

If a queue job is lost, a sweeper (every 3 s) finds expired offers and waiting orders in Postgres and requeues them.

### How do location writes scale?

A ping is `GEOADD` + `ZADD` in Redis, plus one publish per order the rider carries. Postgres is not touched.
50,000 orders a day is small for this; even 5,000 riders pinging every 5 s is 1,000 pings a second.
Next steps if needed: several API instances behind a load balancer (live events already fan out through Redis),
then one GEO key per city zone.

Riders silent for 60 s are filtered out at query time and removed by the sweeper.

## Bonus features

| Feature | How |
|---|---|
| Batching | A rider already holding an order from the same restaurant, with a drop within 2 km, is offered first |
| Surge | More than 50 waiting orders widens the search radius by 50% |
| Rate limiting | Per token; stricter on login and support |

## AI support

The server reads the order (checking the caller may see it) and hands those facts to the model through the
`get_order_status` tool. With no `ANTHROPIC_API_KEY`, or if the model fails or names a status the order is not in,
a fixed template built from the same facts answers instead. The `source` field says which one you got.
Delay reasons are rule-based, so ops see consistent categories.

The model path has not been tested against the live API yet; automated tests cover the template path.

## Deploy

### Vercel

Vercel has no always-running process, so the same code runs differently there:

| Part | Docker / local | Vercel |
|---|---|---|
| Queue and worker | BullMQ | Vercel Queues (beta), consumer in `api/queue.js` |
| Offer timeout | delayed BullMQ job | delayed queue message |
| No free rider | sweeper every 3 s | retry message every 5 s for 10 minutes, then rider pings trigger a sweep |
| Tracking stream | stays open | closes after 300 s; `EventSource` reconnects and gets a new snapshot |

1. `vercel link`
2. Add Postgres (Neon) and Redis (Upstash) from the project's Storage tab, both in Singapore (`sin1`).
   `DATABASE_URL` must be the pooled URL and `REDIS_URL` the `rediss://` URL.
3. Set the variables below, plus `NODEJS_HELPERS=0` so the webhook receives the raw body.
4. `vercel deploy --prod`

### Render or any Docker host

`render.yaml` creates the web service, Postgres and Redis on Render (**New > Blueprint**). Free plans sleep when
idle and the free database expires, so check the current limits before a demo.

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | connections |
| `JWT_SECRET` | required in production |
| `WEBHOOK_SECRET` | the brief asks for `whsec_aiopen_r2_test` |
| `EVAL_ENABLED` | `true` enables `/api/eval/actors` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | creates the admin at startup |
| `ANTHROPIC_API_KEY`, `AI_MODEL` | optional, for model-written support answers |

**Security:** `EVAL_ENABLED=true` lets anyone create accounts and tokens, and the webhook secret above is public.
Both are for evaluation only. Turn the hook off and rotate the secret for real use.

## Assumptions and limits

- The brief does not define the order body. Accepted: `restaurant_id` (required), `items`, `total` or `amount`,
  `drop_location`. A missing drop location is placed about 1.5 km from the restaurant.
- **Prices come from the client** because there is no menu service. A real system must price orders on the server.
- A repeated payment event id returns `409` and changes nothing.
- A new eval rider is offline until the first location ping.
