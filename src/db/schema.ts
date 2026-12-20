/**
 * PostgreSQL 19 schema for hookdash.
 * All statements are idempotent (IF NOT EXISTS).
 */
export const SCHEMA_SQL = `
-- Webhook sources / providers
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT 'generic',
  signing_secret TEXT,
  rate_limit_count INTEGER,
  rate_limit_window_sec INTEGER,
  active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Forwarding endpoints
CREATE TABLE IF NOT EXISTS endpoints (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  event_filter TEXT,
  headers TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  max_retries INTEGER NOT NULL DEFAULT 8,
  rate_limit_count INTEGER,
  rate_limit_window_sec INTEGER,
  batch_size INTEGER,
  batch_window_ms INTEGER,
  transform_script TEXT,
  active SMALLINT NOT NULL DEFAULT 1,
  circuit_state TEXT NOT NULL DEFAULT 'closed',
  circuit_failure_count INTEGER NOT NULL DEFAULT 0,
  circuit_last_failure_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_endpoints_source ON endpoints(source_id);

-- Incoming webhook events
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  event_type TEXT,
  headers TEXT NOT NULL,
  body TEXT NOT NULL,
  content_type TEXT,
  signature_valid SMALLINT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);

-- Delivery attempts (supports distributed workers via FOR UPDATE SKIP LOCKED)
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  last_status_code INTEGER,
  last_response_body TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status);
CREATE INDEX IF NOT EXISTS idx_deliveries_next_retry ON deliveries(next_retry_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(status, next_retry_at, created_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_event ON deliveries(event_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint ON deliveries(endpoint_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_locked ON deliveries(locked_at) WHERE locked_at IS NOT NULL;

-- Runtime settings (key-value JSON)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Schema version tracking
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export const CURRENT_SCHEMA_VERSION = 1;
