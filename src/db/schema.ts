/**
 * PostgreSQL 19 schema for hookrelay.
 * This is the single current schema. Recreate the database to apply it.
 * Statements stay idempotent so a restart against an already-created database is safe.
 */
export const SCHEMA_SQL = `
-- Organizations (top-level multi-tenant security & routing boundary)
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  domain_id TEXT NOT NULL UNIQUE,
  is_site_admin SMALLINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  transform_mode TEXT CHECK (transform_mode IN ('disabled', 'vm', 'vm-pool', 'isolated')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_domain_id_ci ON organizations(LOWER(domain_id));
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_single_site_admin ON organizations(is_site_admin) WHERE is_site_admin = 1;

-- Workspaces / Projects (house-cleaning groups inside an organization)
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_default SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_workspaces_org ON workspaces(organization_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_org_default ON workspaces(organization_id) WHERE is_default = 1;

-- Webhook sources / providers
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  notes TEXT,
  provider TEXT NOT NULL DEFAULT 'generic',
  visibility TEXT NOT NULL DEFAULT 'organization' CHECK (visibility IN ('organization', 'pool')),
  signing_secret TEXT,
  rate_limit_count INTEGER,
  rate_limit_window_sec INTEGER,
  allow_get SMALLINT NOT NULL DEFAULT 0,
  active SMALLINT NOT NULL DEFAULT 1,
  locked SMALLINT NOT NULL DEFAULT 0,
  unlocked_until TIMESTAMPTZ,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name)
);

CREATE INDEX IF NOT EXISTS idx_sources_org ON sources(organization_id);
CREATE INDEX IF NOT EXISTS idx_sources_workspace ON sources(workspace_id);
CREATE INDEX IF NOT EXISTS idx_sources_workspace_active ON sources(workspace_id, active);

-- Forwarding endpoints
CREATE TABLE IF NOT EXISTS endpoints (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  name TEXT,
  notes TEXT,
  http_method TEXT NOT NULL DEFAULT 'POST',
  event_filter TEXT,
  event_type TEXT,
  domain_id TEXT,
  headers TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  connect_timeout_ms INTEGER NOT NULL DEFAULT 10000,
  allow_insecure_tls SMALLINT NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 8,
  rate_limit_count INTEGER,
  rate_limit_window_sec INTEGER,
  max_in_flight INTEGER,
  initial_delay_ms INTEGER NOT NULL DEFAULT 0,
  drain_policy TEXT NOT NULL DEFAULT 'fifo',
  batch_size INTEGER,
  batch_window_ms INTEGER,
  transform_script TEXT,
  transform_failure_policy TEXT NOT NULL DEFAULT 'park',
  kafka_reply_topic TEXT,
  dynamic SMALLINT NOT NULL DEFAULT 0,
  active SMALLINT NOT NULL DEFAULT 1,
  locked SMALLINT NOT NULL DEFAULT 0,
  unlocked_until TIMESTAMPTZ,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  circuit_state TEXT NOT NULL DEFAULT 'closed',
  circuit_failure_count INTEGER NOT NULL DEFAULT 0,
  circuit_last_failure_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_endpoints_org ON endpoints(organization_id);
CREATE INDEX IF NOT EXISTS idx_endpoints_org_event_type ON endpoints(organization_id, event_type) WHERE event_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_endpoints_workspace ON endpoints(workspace_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_endpoints_workspace_url ON endpoints(workspace_id, url);
CREATE INDEX IF NOT EXISTS idx_endpoints_workspace_active ON endpoints(workspace_id, active);
CREATE INDEX IF NOT EXISTS idx_endpoints_circuit_open ON endpoints(circuit_state) WHERE circuit_state = 'open';

-- Routers map many sources to many endpoints (across workspaces within the same organization) and may transform payloads
CREATE TABLE IF NOT EXISTS routers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  notes TEXT,
  event_filter TEXT,
  transform_script TEXT,
  transform_failure_policy TEXT NOT NULL DEFAULT 'park',
  is_default SMALLINT NOT NULL DEFAULT 0,
  active SMALLINT NOT NULL DEFAULT 1,
  locked SMALLINT NOT NULL DEFAULT 0,
  unlocked_until TIMESTAMPTZ,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name)
);

CREATE INDEX IF NOT EXISTS idx_routers_org ON routers(organization_id);
CREATE INDEX IF NOT EXISTS idx_routers_workspace ON routers(workspace_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_routers_workspace_default ON routers(workspace_id) WHERE is_default = 1;
CREATE INDEX IF NOT EXISTS idx_routers_workspace_active ON routers(workspace_id, active);

CREATE TABLE IF NOT EXISTS router_sources (
  router_id TEXT NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (router_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_router_sources_source ON router_sources(source_id);

CREATE TABLE IF NOT EXISTS router_endpoints (
  router_id TEXT NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (router_id, endpoint_id)
);

CREATE INDEX IF NOT EXISTS idx_router_endpoints_endpoint ON router_endpoints(endpoint_id);

-- Incoming webhook events
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id),
  origin_pool_event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  pool_routing_status TEXT,
  pool_routing_note TEXT,
  event_type TEXT,
  headers TEXT NOT NULL,
  body TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  content_type TEXT,
  signature_valid SMALLINT,
  auth_token_valid SMALLINT NOT NULL DEFAULT 0,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_events_org_received ON events(organization_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
CREATE INDEX IF NOT EXISTS idx_events_workspace_received ON events(workspace_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_source_received ON events(source_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_workspace_source_received ON events(workspace_id, source_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_workspace_type_received ON events(workspace_id, event_type, received_at DESC);

-- Delivery attempts (supports distributed workers via FOR UPDATE SKIP LOCKED)
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  router_id TEXT NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  first_eligible_at TIMESTAMPTZ,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  lock_token TEXT,
  last_status_code INTEGER,
  last_response_body TEXT,
  last_error TEXT,
  max_retries INTEGER,
  endpoint_url_override TEXT,
  router_transformed_body TEXT,
  router_transformed_headers TEXT,
  router_transformed_query TEXT,
  transform_failed_stage TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_deliveries_status ON deliveries(status);
CREATE INDEX IF NOT EXISTS idx_deliveries_next_retry ON deliveries(next_retry_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(status, next_retry_at, created_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_event ON deliveries(event_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint ON deliveries(endpoint_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_router ON deliveries(router_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_locked ON deliveries(locked_at) WHERE locked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deliveries_first_eligible ON deliveries(first_eligible_at) WHERE first_eligible_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deliveries_event_status ON deliveries(event_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint_status ON deliveries(endpoint_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint_created ON deliveries(endpoint_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_router_status ON deliveries(router_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_due_queue ON deliveries(endpoint_id, created_at)
  WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint_last_error ON deliveries(endpoint_id, completed_at DESC NULLS LAST, created_at DESC)
  WHERE last_error IS NOT NULL;

-- One row per HTTP delivery attempt, including the request/response snapshot.
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  request_method TEXT NOT NULL,
  request_url TEXT NOT NULL,
  request_headers TEXT NOT NULL,
  request_body TEXT,
  response_status INTEGER,
  response_headers TEXT,
  response_body TEXT,
  error TEXT,
  duration_ms INTEGER,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_delivery ON delivery_attempts(delivery_id, attempt, attempted_at);

-- Router transform dedupe keys. Expired rows are ignored and replaced on the next matching event.
CREATE TABLE IF NOT EXISTS router_dedupe_keys (
  router_id TEXT NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (router_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_router_dedupe_keys_expires ON router_dedupe_keys(expires_at);

-- Runtime settings (key-value JSON)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Scheduled cron jobs (HTTP, internal webhook, or PostgreSQL script)
CREATE TABLE IF NOT EXISTS cron_jobs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  schedule TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'http',
  source_name TEXT,
  target_url TEXT,
  method TEXT NOT NULL DEFAULT 'POST',
  headers TEXT,
  payload TEXT,
  sql_query TEXT,
  enabled SMALLINT NOT NULL DEFAULT 1,
  last_run_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  next_run_at TIMESTAMPTZ,
  running_since TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name)
);

CREATE INDEX IF NOT EXISTS idx_cron_jobs_due ON cron_jobs(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_cron_jobs_workspace ON cron_jobs(workspace_id);

CREATE TABLE IF NOT EXISTS cron_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER,
  output TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id, started_at DESC);

-- Distributed worker pod heartbeats
CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL,
  pid INTEGER NOT NULL,
  concurrency INTEGER NOT NULL,
  in_flight_count INTEGER NOT NULL DEFAULT 0,
  total_dispatched BIGINT NOT NULL DEFAULT 0,
  total_completed BIGINT NOT NULL DEFAULT 0,
  total_errors BIGINT NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_worker_heartbeats_seen ON worker_heartbeats(last_seen_at DESC);

-- Named source auth tokens (many-to-many with sources)
CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  active SMALLINT NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name)
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_workspace ON auth_tokens(workspace_id);

CREATE TABLE IF NOT EXISTS source_auth_tokens (
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  token_id TEXT NOT NULL REFERENCES auth_tokens(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_id, token_id)
);

CREATE INDEX IF NOT EXISTS idx_source_auth_tokens_token ON source_auth_tokens(token_id);

-- Local database-backed users (identity only; roles & domain_id live on organizations/memberships)
-- Legacy columns role and domain_id are retained nullable for smooth upgrades from single-tenant DBs.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT,
  domain_id TEXT,
  display_name TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('operator', 'admin')),
  active SMALLINT NOT NULL DEFAULT 1,
  must_change_password SMALLINT NOT NULL DEFAULT 0,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci ON users(LOWER(email)) WHERE email IS NOT NULL;

-- Organization memberships (replaces user_workspaces as the multi-tenant RBAC boundary)
CREATE TABLE IF NOT EXISTS organization_memberships (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'support', 'operator')),
  invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_user ON organization_memberships(user_id);

-- Organization member invitations (token_hash stores SHA-256 of the opaque invite token)
CREATE TABLE IF NOT EXISTS organization_invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'support', 'operator')),
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  accepted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  email_sent_at TIMESTAMPTZ,
  email_error TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_invitations_pending_email
  ON organization_invitations(organization_id, LOWER(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_org_invitations_org ON organization_invitations(organization_id, created_at DESC);

-- Organization subscriptions to common-pool sources (owned by the site_admin organization)
CREATE TABLE IF NOT EXISTS organization_pool_subscriptions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  pool_source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  endpoint_id TEXT REFERENCES endpoints(id) ON DELETE CASCADE,
  router_id TEXT REFERENCES routers(id) ON DELETE SET NULL,
  active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_org_pool_subs_lookup
  ON organization_pool_subscriptions(pool_source_id, organization_id, event_type)
  WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_org_pool_subs_org
  ON organization_pool_subscriptions(organization_id);

-- Audit logs (impersonation, organization/member/invite changes, and operator/admin mutations)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  impersonated_organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  impersonated_role TEXT,
  target_organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  metadata TEXT,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_target_org ON audit_logs(target_organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id, created_at DESC);

-- Opaque server-side user sessions (only SHA-256 hash of cookie token is stored)
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  active_organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  impersonated_organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
  impersonated_role TEXT CHECK (impersonated_role IN ('admin', 'operator')),
  impersonation_started_at TIMESTAMPTZ,
  impersonation_expires_at TIMESTAMPTZ,
  impersonation_reason TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_impersonated ON user_sessions(impersonated_organization_id)
  WHERE impersonated_organization_id IS NOT NULL;

-- Legacy per-user workspace assignments (superseded by organization_memberships)
CREATE TABLE IF NOT EXISTS user_workspaces (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_user_workspaces_workspace ON user_workspaces(workspace_id);

-- Per-user saved Event Log filters (owner_key is 'user:<id>', 'env:<username>', or 'anon')
CREATE TABLE IF NOT EXISTS user_saved_filters (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL DEFAULT 'org_default' REFERENCES organizations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_key TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_saved_filters_owner ON user_saved_filters(owner_key, workspace_id, updated_at DESC);

-- OIDC / SSO identity providers (Zitadel, Authentik, Keycloak, Google, Microsoft, Okta, Auth0, GitLab, generic OIDC)
CREATE TABLE IF NOT EXISTS oidc_providers (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL DEFAULT 'oidc',
  issuer_url TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT,
  scopes TEXT NOT NULL DEFAULT 'openid profile email',
  default_role TEXT NOT NULL DEFAULT 'operator' CHECK (default_role IN ('operator', 'admin')),
  admin_claim TEXT,
  admin_claim_value TEXT,
  auto_create_users SMALLINT NOT NULL DEFAULT 1,
  enabled SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Links external OIDC (provider_id, sub) identities to local users rows
CREATE TABLE IF NOT EXISTS user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES oidc_providers(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider_id, subject)
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

-- Durable queue for endpoint HTTP responses waiting to be published to Kafka
CREATE TABLE IF NOT EXISTS kafka_reply_outbox (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  message_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  locked_by TEXT,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kafka_reply_outbox_created ON kafka_reply_outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_kafka_reply_outbox_unlocked ON kafka_reply_outbox(locked_at, created_at);
`;
