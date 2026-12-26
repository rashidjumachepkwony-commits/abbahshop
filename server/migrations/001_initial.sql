CREATE TABLE IF NOT EXISTS migration_state (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_inbox (
  transaction_id TEXT PRIMARY KEY,
  terminal_id TEXT NOT NULL,
  register_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  sale_id BIGINT,
  status TEXT NOT NULL DEFAULT 'received',
  error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS mpesa_payments (
  id BIGSERIAL PRIMARY KEY,
  transaction_id TEXT NOT NULL UNIQUE,
  merchant_request_id TEXT UNIQUE,
  checkout_request_id TEXT UNIQUE,
  phone_number TEXT,
  amount_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  mpesa_receipt TEXT,
  result_code TEXT,
  result_description TEXT,
  raw_callback JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS mpesa_callbacks (
  checkout_request_id TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS central_sales (
  id BIGSERIAL PRIMARY KEY,
  transaction_id TEXT NOT NULL UNIQUE,
  terminal_id TEXT NOT NULL,
  register_id TEXT NOT NULL,
  cashier_id TEXT NOT NULL,
  receipt_number TEXT NOT NULL UNIQUE,
  subtotal_cents INTEGER NOT NULL,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL,
  payment_method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  sold_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS central_sale_items (
  id BIGSERIAL PRIMARY KEY,
  sale_id BIGINT NOT NULL REFERENCES central_sales(id),
  product_id TEXT NOT NULL,
  quantity NUMERIC(12, 3) NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  line_total_cents INTEGER NOT NULL,
  UNIQUE(sale_id, product_id)
);

CREATE TABLE IF NOT EXISTS sync_conflicts (
  id BIGSERIAL PRIMARY KEY,
  transaction_id TEXT NOT NULL,
  terminal_id TEXT NOT NULL,
  conflict_type TEXT NOT NULL,
  details JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO migration_state (version) VALUES (1)
ON CONFLICT (version) DO NOTHING;
