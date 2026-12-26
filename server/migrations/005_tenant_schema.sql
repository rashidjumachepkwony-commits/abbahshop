BEGIN;

CREATE TABLE IF NOT EXISTS cloud_tenants (
  tenant_id UUID PRIMARY KEY,
  business_code TEXT NOT NULL UNIQUE,
  business_name TEXT NOT NULL,
  license_id UUID UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO cloud_tenants (tenant_id,business_code,business_name)
VALUES ('00000000-0000-4000-8000-000000000001','ABBAH-LEGACY','Legacy ABBAH business')
ON CONFLICT (tenant_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS tenant_sync_credentials (
  credential_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES cloud_tenants(tenant_id),
  token_hash TEXT NOT NULL UNIQUE,
  credential_source TEXT NOT NULL DEFAULT 'paired' CHECK (credential_source IN ('paired','environment')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tenant_sync_credentials_tenant_idx ON tenant_sync_credentials(tenant_id);

CREATE TABLE IF NOT EXISTS tenant_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES cloud_tenants(tenant_id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tenant_pairing_codes_expiry_idx ON tenant_pairing_codes(expires_at);

CREATE TABLE IF NOT EXISTS online_license_activations (
  activation_code_hash TEXT PRIMARY KEY,
  license_id UUID NOT NULL UNIQUE,
  installation_id UUID NOT NULL,
  license_document JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  redeemed_installation_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_owner_credentials (
  tenant_id UUID PRIMARY KEY REFERENCES cloud_tenants(tenant_id),
  password_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS tenant_owner_activation_codes (
  tenant_id UUID PRIMARY KEY REFERENCES cloud_tenants(tenant_id),
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_cloud_records (
  tenant_id UUID NOT NULL REFERENCES cloud_tenants(tenant_id),
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id,table_name,record_id)
);
CREATE INDEX IF NOT EXISTS tenant_cloud_records_updated_idx
  ON tenant_cloud_records(tenant_id,table_name,updated_at DESC);

CREATE TABLE IF NOT EXISTS tenant_cloud_sync_runs (
  tenant_id UUID NOT NULL REFERENCES cloud_tenants(tenant_id),
  run_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('uploading','completed','failed')),
  expected_records INTEGER NOT NULL CHECK (expected_records >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,run_id)
);
CREATE INDEX IF NOT EXISTS tenant_cloud_sync_runs_completed_idx
  ON tenant_cloud_sync_runs(tenant_id,status,completed_at DESC);

CREATE TABLE IF NOT EXISTS tenant_cloud_sync_stage (
  tenant_id UUID NOT NULL,
  run_id UUID NOT NULL,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  PRIMARY KEY (tenant_id,run_id,table_name,record_id),
  FOREIGN KEY (tenant_id,run_id) REFERENCES tenant_cloud_sync_runs(tenant_id,run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tenant_cloud_change_events (
  tenant_id UUID NOT NULL REFERENCES cloud_tenants(tenant_id),
  event_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id,event_id)
);
CREATE INDEX IF NOT EXISTS tenant_cloud_change_events_occurred_idx
  ON tenant_cloud_change_events(tenant_id,occurred_at DESC);

INSERT INTO tenant_cloud_records (tenant_id,table_name,record_id,payload,updated_at)
SELECT '00000000-0000-4000-8000-000000000001',table_name,record_id,payload,updated_at FROM cloud_records
ON CONFLICT (tenant_id,table_name,record_id) DO NOTHING;
INSERT INTO tenant_cloud_sync_runs (tenant_id,run_id,status,expected_records,started_at,completed_at)
SELECT '00000000-0000-4000-8000-000000000001',run_id,status,expected_records,started_at,completed_at FROM cloud_sync_runs
ON CONFLICT (tenant_id,run_id) DO NOTHING;
INSERT INTO tenant_cloud_sync_stage (tenant_id,run_id,table_name,record_id,payload)
SELECT '00000000-0000-4000-8000-000000000001',s.run_id,s.table_name,s.record_id,s.payload
FROM cloud_sync_stage s
JOIN tenant_cloud_sync_runs r ON r.tenant_id='00000000-0000-4000-8000-000000000001' AND r.run_id=s.run_id
ON CONFLICT (tenant_id,run_id,table_name,record_id) DO NOTHING;
INSERT INTO tenant_cloud_change_events (tenant_id,event_id,table_name,record_id,operation,payload,occurred_at)
SELECT '00000000-0000-4000-8000-000000000001',event_id,table_name,record_id,operation,payload,occurred_at FROM cloud_change_events
ON CONFLICT (tenant_id,event_id) DO NOTHING;
INSERT INTO migration_state (version) VALUES (5) ON CONFLICT (version) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'abbah_worker') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE cloud_tenants, tenant_sync_credentials, tenant_pairing_codes, online_license_activations, tenant_owner_credentials, tenant_owner_activation_codes, tenant_cloud_records, tenant_cloud_sync_runs, tenant_cloud_sync_stage, tenant_cloud_change_events TO abbah_worker';
  END IF;
END
$$;

COMMIT;
