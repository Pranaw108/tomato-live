CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = orders carried + offers waiting. The CHECK makes over-capacity impossible.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  total           numeric(12,2) NOT NULL CHECK (total > 0),
  items           jsonb NOT NULL DEFAULT '[]',
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_waiting_idx ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One live offer and one winner per order, whatever the application does.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id, created_at);

CREATE TABLE IF NOT EXISTS order_events (
  id       bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type     text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  amount      numeric(12,2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
