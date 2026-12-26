import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { randomBytes } from 'node:crypto';
import { SCHEMA_SQL } from './schema.js';
import type { EndpointConfig, HookRelayConfig } from '../types/index.js';
import { validateTransformScript } from '../delivery/transform.js';
import { parseEndpointHttpSettings } from '../delivery/http-client.js';
import { parseArtifactName, parseArtifactNotes } from '../artifact-meta.js';
import { attachEndpointToDefaultRouter, attachSourceToDefaultRouter, ensureDefaultRouter } from '../default-router.js';
import { parseTransformFailurePolicy } from '../delivery/transform-failure.js';
import { parseKafkaReplyTopic } from '../delivery/kafka-reply.js';
import { closeCronPool, initCronRole } from './cron-role.js';

let pool: Pool | null = null;
let lastConnectionUrl: string | null = null;

function generateId(prefix = ''): string {
  return `${prefix}${randomBytes(8).toString('hex')}`;
}

export function resolveDatabaseUrl(config?: HookRelayConfig): string {
  const fromConfig = config?.database?.url?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = process.env.DATABASE_URL?.trim();
  if (fromEnv) return fromEnv;
  return 'postgres://hookrelay:hookrelay@localhost:5432/hookrelay';
}

/**
 * Get the active PostgreSQL connection pool.
 */
export function getPool(): Pool {
  if (!pool) {
    throw new Error('PostgreSQL pool has not been initialized. Call initDatabase(config) first.');
  }
  return pool;
}

/**
 * Convenience helper for parameterized queries on the shared pool.
 */
export async function query<T extends QueryResultRow = any>(
  text: string,
  params?: unknown[],
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params);
}

/**
 * Run a callback inside a PostgreSQL transaction with automatic commit/rollback.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Initialize the PostgreSQL pool, wait for connectivity, and apply the schema.
 */
export async function initDatabase(config?: HookRelayConfig): Promise<Pool> {
  const url = resolveDatabaseUrl(config);
  if (pool && lastConnectionUrl === url) {
    return pool;
  }

  if (pool) {
    await pool.end().catch(() => {});
    pool = null;
  }

  const maxPool = config?.database?.pool_size ?? 20;
  pool = new Pool({
    connectionString: url,
    max: maxPool,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  lastConnectionUrl = url;

  pool.on('error', (err) => {
    console.error('[hookrelay-db] Unexpected PostgreSQL pool error:', err.message);
  });

  await applySchema(pool);
  await initCronRole(pool, url);

  const safeDisplay = url.replace(/:\/\/([^:]+):[^@]+@/, '://$1:***@');
  console.log(`[hookrelay] PostgreSQL ready (${safeDisplay}, pool max: ${maxPool})`);
  return pool;
}

/**
 * Create the PostgreSQL schema on an empty database.
 */
async function applySchema(pgPool: Pool): Promise<void> {
  // Upgrade existing pre-multi-tenant tables safely before applying SCHEMA_SQL indexes.
  const hasWorkspaces = await pgPool.query<{ exists: boolean }>(
    `SELECT to_regclass('workspaces') IS NOT NULL AS exists`,
  );
  if (hasWorkspaces.rows[0]?.exists) {
    await pgPool.query(`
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
      )
    `);
    await pgPool.query(`
      INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status)
      VALUES
        ('org_site_admin', 'site-admin', 'Site Admin', 'site-admin', 1, 'active'),
        ('org_default', 'default', 'Default Organization', 'default', 0, 'active')
      ON CONFLICT (id) DO NOTHING
    `);
    await pgPool.query(`ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS organization_id TEXT`);
    await pgPool.query(`UPDATE workspaces SET organization_id = 'org_default' WHERE organization_id IS NULL`);
    await pgPool.query(`ALTER TABLE workspaces ALTER COLUMN organization_id SET NOT NULL`);
    await pgPool.query(`ALTER TABLE workspaces ALTER COLUMN organization_id SET DEFAULT 'org_default'`);
    await pgPool.query(`ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_slug_key`);
    await pgPool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_org_slug ON workspaces(organization_id, slug)`);
    await pgPool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_org_default ON workspaces(organization_id) WHERE is_default = 1`);

    for (const table of ['sources', 'endpoints', 'routers', 'events', 'cron_jobs', 'auth_tokens', 'user_saved_filters']) {
      await pgPool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS organization_id TEXT`);
      await pgPool.query(`
        UPDATE ${table} t
        SET organization_id = COALESCE(w.organization_id, 'org_default')
        FROM workspaces w
        WHERE t.workspace_id = w.id AND t.organization_id IS NULL
      `);
      await pgPool.query(`UPDATE ${table} SET organization_id = 'org_default' WHERE organization_id IS NULL`);
      await pgPool.query(`ALTER TABLE ${table} ALTER COLUMN organization_id SET NOT NULL`);
      await pgPool.query(`ALTER TABLE ${table} ALTER COLUMN organization_id SET DEFAULT 'org_default'`);
    }

    await pgPool.query(`ALTER TABLE sources ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'organization'`);
    await pgPool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS origin_pool_event_id TEXT`);
    await pgPool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS pool_routing_status TEXT`);
    await pgPool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS pool_routing_note TEXT`);
    await pgPool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`);
    await pgPool.query(`ALTER TABLE users ALTER COLUMN domain_id DROP NOT NULL`).catch(() => {});
    await pgPool.query(`ALTER TABLE endpoints DROP CONSTRAINT IF EXISTS endpoints_domain_id_fkey`);

    const hasUserSessions = await pgPool.query<{ exists: boolean }>(
      `SELECT to_regclass('user_sessions') IS NOT NULL AS exists`,
    );
    if (hasUserSessions.rows[0]?.exists) {
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS active_organization_id TEXT`);
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS impersonated_organization_id TEXT`);
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS impersonated_role TEXT`);
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS impersonation_started_at TIMESTAMPTZ`);
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS impersonation_expires_at TIMESTAMPTZ`);
      await pgPool.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS impersonation_reason TEXT`);
    }
  }

  await pgPool.query(SCHEMA_SQL);
  await pgPool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS query TEXT NOT NULL DEFAULT ''`);
  await pgPool.query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS router_transformed_query TEXT`);
  await pgPool.query(`ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS kafka_reply_topic TEXT`);
  await pgPool.query(`ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS dynamic SMALLINT NOT NULL DEFAULT 0`);
  await pgPool.query(`ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS event_type TEXT`);
  await pgPool.query(`ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS domain_id TEXT`);
  await pgPool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS domain_id TEXT`);
  await pgPool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`);
  await pgPool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS auth_token_valid SMALLINT NOT NULL DEFAULT 0`);
  await pgPool.query(`ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS endpoint_url_override TEXT`);

  // Seed system organizations: dedicated site-admin org and default standard org.
  await pgPool.query(`
    INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status)
    VALUES
      ('org_site_admin', 'site-admin', 'Site Admin', 'site-admin', 1, 'active'),
      ('org_default', 'default', 'Default Organization', 'default', 0, 'active')
    ON CONFLICT (id) DO NOTHING
  `);

  // Ensure default workspaces exist for both system organizations.
  await pgPool.query(
    `INSERT INTO workspaces (id, organization_id, slug, name, description, is_default)
     VALUES
       ('ws_default', 'org_default', 'default', 'Default', 'Default workspace for unqualified webhooks.', 1),
       ('ws_site_admin', 'org_site_admin', 'default', 'Pool & System', 'Default workspace for site admin & common pool sources.', 1)
     ON CONFLICT (id) DO NOTHING`,
  );
  await ensureDefaultRouter(pgPool, 'ws_default');
  await ensureDefaultRouter(pgPool, 'ws_site_admin');

  // Ensure every existing user has at least one organization membership (never auto-promote to site_admin).
  await pgPool.query(`
    INSERT INTO organization_memberships (organization_id, user_id, role)
    SELECT 'org_default', u.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'operator' END
    FROM users u
    WHERE NOT EXISTS (
      SELECT 1 FROM organization_memberships m WHERE m.user_id = u.id
    )
    ON CONFLICT (organization_id, user_id) DO NOTHING
  `);
}

/**
 * Close the PostgreSQL connection pool gracefully.
 */
export async function closeDatabase(): Promise<void> {
  await closeCronPool();
  if (pool) {
    const active = pool;
    pool = null;
    lastConnectionUrl = null;
    await active.end();
  }
}

async function seedEndpoint(
  client: Pool | PoolClient,
  config: HookRelayConfig,
  endpoint: EndpointConfig,
): Promise<void> {
  const domainId = endpoint.domain_id?.trim().toLowerCase() || null;
  const eventType = endpoint.event_type?.trim() || null;
  if (domainId) {
    const profile = await client.query('SELECT 1 FROM users WHERE domain_id = $1', [domainId]);
    if (!profile.rows[0]) {
      throw new Error(`Endpoint ${endpoint.url}: domain_id "${domainId}" does not match a user profile.`);
    }
  }
  const existing = await client.query<{ id: string }>(
    'SELECT id FROM endpoints WHERE workspace_id = $1 AND url = $2',
    ['ws_default', endpoint.url],
  );
  if (existing.rows[0]) {
    const updates: string[] = [];
    const values: unknown[] = [];
    if (endpoint.dynamic !== undefined) {
      updates.push(`dynamic = $${values.length + 1}`);
      values.push(endpoint.dynamic ? 1 : 0);
    }
    if (endpoint.event_type !== undefined) {
      updates.push(`event_type = $${values.length + 1}`);
      values.push(eventType);
    }
    if (endpoint.domain_id !== undefined) {
      updates.push(`domain_id = $${values.length + 1}`);
      values.push(domainId);
    }
    if (updates.length > 0) {
      values.push(existing.rows[0].id);
      await client.query(
        `UPDATE endpoints SET ${updates.join(', ')} WHERE id = $${values.length}`,
        values,
      );
    }
    await attachEndpointToDefaultRouter(client, 'ws_default', existing.rows[0].id);
    return;
  }
  const http = parseEndpointHttpSettings(
    {
      timeout_ms: endpoint.timeout_ms,
      connect_timeout_ms: endpoint.connect_timeout_ms,
      allow_insecure_tls: endpoint.allow_insecure_tls,
    },
    { defaultTimeoutMs: config.delivery.default_timeout },
  );
  if (!http.ok) {
    throw new Error(`Endpoint ${endpoint.url}: ${http.error}`);
  }
  const endpointName = parseArtifactName(endpoint.name);
  if (!endpointName.ok) throw new Error(`Endpoint ${endpoint.url}: ${endpointName.error}`);
  const endpointNotes = parseArtifactNotes(endpoint.notes);
  if (!endpointNotes.ok) throw new Error(`Endpoint ${endpoint.url}: ${endpointNotes.error}`);
  const kafkaReplyTopic = parseKafkaReplyTopic(endpoint.kafka_reply_topic);
  if (!kafkaReplyTopic.ok) throw new Error(`Endpoint ${endpoint.url}: ${kafkaReplyTopic.error}`);
  const endpointId = generateId('ep_');
  await client.query(
    `INSERT INTO endpoints (
       id, workspace_id, url, name, notes, http_method, event_filter, headers, timeout_ms, max_retries,
       rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms,
       drain_policy, batch_size, batch_window_ms, transform_script, transform_failure_policy,
       connect_timeout_ms, allow_insecure_tls, kafka_reply_topic, dynamic, event_type, domain_id
     ) VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
    [
      endpointId,
      endpoint.url,
      endpointName.value,
      endpointNotes.value,
      endpoint.http_method === 'GET' ? 'GET' : 'POST',
      endpoint.events ? JSON.stringify(endpoint.events) : null,
      endpoint.headers ? JSON.stringify(endpoint.headers) : null,
      http.value.timeoutMs,
      endpoint.max_retries ?? config.delivery.default_max_retries,
      endpoint.rate_limit?.count ?? null,
      endpoint.rate_limit?.window_sec ?? null,
      endpoint.max_in_flight ?? null,
      endpoint.initial_delay_ms ?? 0,
      endpoint.drain_policy ?? 'fifo',
      endpoint.batch?.size ?? null,
      endpoint.batch?.window_ms ?? null,
      endpoint.transform ?? null,
      parseTransformFailurePolicy(endpoint.transform_failure_policy),
      http.value.connectTimeoutMs,
      http.value.allowInsecureTls ? 1 : 0,
      kafkaReplyTopic.value,
      endpoint.dynamic ? 1 : 0,
      eventType,
      domainId,
    ],
  );
  await attachEndpointToDefaultRouter(client, 'ws_default', endpointId);
}

/**
 * Seed sources, endpoints, and routers defined in YAML config into PostgreSQL.
 */
export async function seedFromConfig(config: HookRelayConfig): Promise<void> {
  const sources = config.sources ?? [];
  const topEndpoints = config.endpoints ?? [];
  const routers = config.routers ?? [];
  if (sources.length === 0 && topEndpoints.length === 0 && routers.length === 0) {
    console.log('[hookrelay] Seeded 0 source(s) from config');
    return;
  }

  await withTransaction(async (client) => {
    for (const source of sources) {
      const sourceNotes = parseArtifactNotes(source.notes);
      if (!sourceNotes.ok) throw new Error(`Source ${source.name}: ${sourceNotes.error}`);
      const sourceRes = await client.query<{ id: string }>(
        `INSERT INTO sources (id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active)
         VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, $8, 1)
         ON CONFLICT (workspace_id, name) DO UPDATE SET
           notes = EXCLUDED.notes,
           provider = EXCLUDED.provider,
           signing_secret = EXCLUDED.signing_secret,
           rate_limit_count = EXCLUDED.rate_limit_count,
           rate_limit_window_sec = EXCLUDED.rate_limit_window_sec,
           allow_get = EXCLUDED.allow_get
         RETURNING id`,
        [
          generateId('src_'),
          source.name,
          sourceNotes.value,
          source.provider,
          source.signing_secret ?? null,
          source.rate_limit?.count ?? null,
          source.rate_limit?.window_sec ?? null,
          source.allow_get ? 1 : 0,
        ],
      );

      const sourceId = sourceRes.rows[0].id;
      await attachSourceToDefaultRouter(client, 'ws_default', sourceId);
    }

    for (const endpoint of topEndpoints) {
      await seedEndpoint(client, config, endpoint);
    }

    const defaultRouterId = await ensureDefaultRouter(client, 'ws_default');
    const claimedSourceIds = new Set<string>();
    const claimedEndpointIds = new Set<string>();

    for (const router of routers) {
      const notes = parseArtifactNotes(router.notes);
      if (!notes.ok) throw new Error(`Router ${router.name}: ${notes.error}`);
      const transform =
        typeof router.transform === 'string' && router.transform.trim() ? router.transform : null;
      if (transform) {
        const syntaxError = validateTransformScript(transform);
        if (syntaxError) throw new Error(`Router ${router.name}: ${syntaxError}`);
      }

      const isDefault = Boolean(router.is_default) || router.name === 'default';
      let routerId = isDefault ? defaultRouterId : null;
      if (!routerId) {
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM routers WHERE workspace_id = $1 AND name = $2',
          ['ws_default', router.name],
        );
        routerId = existing.rows[0]?.id ?? null;
      }

      if (routerId) {
        await client.query(
          `UPDATE routers
           SET name = $1, notes = $2, event_filter = $3, transform_script = $4, transform_failure_policy = $5, active = $6
           WHERE id = $7 AND workspace_id = $8`,
          [
            isDefault ? 'default' : router.name,
            notes.value,
            router.events ? JSON.stringify(router.events) : null,
            transform,
            parseTransformFailurePolicy(router.transform_failure_policy),
            router.active === false ? 0 : 1,
            routerId,
            'ws_default',
          ],
        );
      } else {
        routerId = generateId('rtr_');
        await client.query(
          `INSERT INTO routers (id, workspace_id, name, notes, event_filter, transform_script, transform_failure_policy, is_default, active)
           VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, 0, $7)`,
          [
            routerId,
            router.name,
            notes.value,
            router.events ? JSON.stringify(router.events) : null,
            transform,
            parseTransformFailurePolicy(router.transform_failure_policy),
            router.active === false ? 0 : 1,
          ],
        );
      }

      await client.query('DELETE FROM router_sources WHERE router_id = $1', [routerId]);
      await client.query('DELETE FROM router_endpoints WHERE router_id = $1', [routerId]);

      for (const sourceName of router.sources ?? []) {
        const sourceRes = await client.query<{ id: string }>(
          'SELECT id FROM sources WHERE workspace_id = $1 AND name = $2',
          ['ws_default', sourceName],
        );
        if (!sourceRes.rows[0]) {
          throw new Error(`Router ${router.name}: missing source "${sourceName}"`);
        }
        await client.query(
          'INSERT INTO router_sources (router_id, source_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [routerId, sourceRes.rows[0].id],
        );
        if (!isDefault) claimedSourceIds.add(sourceRes.rows[0].id);
      }

      for (const endpointUrl of router.endpoints ?? []) {
        const endpointRes = await client.query<{ id: string }>(
          'SELECT id FROM endpoints WHERE workspace_id = $1 AND url = $2',
          ['ws_default', endpointUrl],
        );
        if (!endpointRes.rows[0]) {
          throw new Error(`Router ${router.name}: missing endpoint "${endpointUrl}"`);
        }
        await client.query(
          'INSERT INTO router_endpoints (router_id, endpoint_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [routerId, endpointRes.rows[0].id],
        );
        if (!isDefault) claimedEndpointIds.add(endpointRes.rows[0].id);
      }
    }

    for (const sourceId of claimedSourceIds) {
      await client.query('DELETE FROM router_sources WHERE router_id = $1 AND source_id = $2', [
        defaultRouterId,
        sourceId,
      ]);
    }
    for (const endpointId of claimedEndpointIds) {
      await client.query('DELETE FROM router_endpoints WHERE router_id = $1 AND endpoint_id = $2', [
        defaultRouterId,
        endpointId,
      ]);
    }
  });

  console.log(
    `[hookrelay] Seeded ${sources.length} source(s), ${topEndpoints.length} top-level endpoint(s), ${routers.length} router(s) from config`,
  );
}
