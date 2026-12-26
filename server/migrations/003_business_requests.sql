CREATE TABLE IF NOT EXISTS cloud_business_requests (
  request_id UUID PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS cloud_business_requests_created_idx
  ON cloud_business_requests(created_at);
