import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { randomBytes } from 'node:crypto';
import { SCHEMA_SQL, CURRENT_SCHEMA_VERSION } from './schema.js';
import type { HookRelayConfig } from '../types/index.js';
import { parseEndpointHttpSettings } from '../delivery/http-client.js';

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
 * Initialize the PostgreSQL pool, wait for connectivity, and apply schema/migrations.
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

  // Apply schema idempotently
  await applySchema(pool);

  const safeDisplay = url.replace(/:\/\/([^:]+):[^@]+@/, '://$1:***@');
  console.log(`[hookrelay] PostgreSQL ready (${safeDisplay}, pool max: ${maxPool})`);
  return pool;
}

/**
 * Apply the baseline PostgreSQL schema idempotently and record the schema version.
 */
async function applySchema(pgPool: Pool): Promise<void> {
  await pgPool.query(SCHEMA_SQL);
  // Ensure default workspace always exists
  await pgPool.query(
    `INSERT INTO workspaces (id, slug, name, description, is_default)
     VALUES ('ws_default', 'default', 'Default', 'Default workspace for unqualified webhooks and existing resources.', 1)
     ON CONFLICT (id) DO NOTHING`,
  );
  // Ensure workspace_id columns exist when upgrading an existing v1 database in-place
  await pgPool.query(`
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE auth_tokens ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE cron_jobs ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE user_saved_filters ADD COLUMN IF NOT EXISTS workspace_id TEXT NOT NULL DEFAULT 'ws_default' REFERENCES workspaces(id) ON DELETE CASCADE;
    ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS lock_token TEXT;
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS allow_get SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS http_method TEXT NOT NULL DEFAULT 'POST';
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS initial_delay_ms INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS connect_timeout_ms INTEGER NOT NULL DEFAULT 10000;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS allow_insecure_tls SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS first_eligible_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS idx_deliveries_first_eligible ON deliveries(first_eligible_at) WHERE first_eligible_at IS NOT NULL;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sources_name_key') THEN
        ALTER TABLE sources DROP CONSTRAINT sources_name_key;
        ALTER TABLE sources ADD CONSTRAINT sources_workspace_id_name_key UNIQUE (workspace_id, name);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_tokens_name_key') THEN
        ALTER TABLE auth_tokens DROP CONSTRAINT auth_tokens_name_key;
        ALTER TABLE auth_tokens ADD CONSTRAINT auth_tokens_workspace_id_name_key UNIQUE (workspace_id, name);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cron_jobs_name_key') THEN
        ALTER TABLE cron_jobs DROP CONSTRAINT cron_jobs_name_key;
        ALTER TABLE cron_jobs ADD CONSTRAINT cron_jobs_workspace_id_name_key UNIQUE (workspace_id, name);
      END IF;
    END $$;
  `);
  await pgPool.query(
    'INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
    [CURRENT_SCHEMA_VERSION],
  );
}

/**
 * Close the PostgreSQL connection pool gracefully.
 */
export async function closeDatabase(): Promise<void> {
  if (pool) {
    const active = pool;
    pool = null;
    lastConnectionUrl = null;
    await active.end();
  }
}

/**
 * Seed sources and endpoints defined in YAML config into PostgreSQL.
 */
export async function seedFromConfig(config: HookRelayConfig): Promise<void> {
  if (config.sources.length === 0) {
    console.log('[hookrelay] Seeded 0 source(s) from config');
    return;
  }

  await withTransaction(async (client) => {
    for (const source of config.sources) {
      const sourceRes = await client.query<{ id: string }>(
        `INSERT INTO sources (id, workspace_id, name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
         VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, 1)
         ON CONFLICT (workspace_id, name) DO UPDATE SET
           provider = EXCLUDED.provider,
           signing_secret = EXCLUDED.signing_secret,
           rate_limit_count = EXCLUDED.rate_limit_count,
           rate_limit_window_sec = EXCLUDED.rate_limit_window_sec
         RETURNING id`,
        [
          generateId('src_'),
          source.name,
          source.provider,
          source.signing_secret ?? null,
          source.rate_limit?.count ?? null,
          source.rate_limit?.window_sec ?? null,
        ],
      );

      const sourceId = sourceRes.rows[0].id;

      for (const endpoint of source.endpoints) {
        const existing = await client.query(
          'SELECT id FROM endpoints WHERE url = $1 AND source_id = $2',
          [endpoint.url, sourceId],
        );
        if (existing.rowCount === 0) {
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
          await client.query(
            `INSERT INTO endpoints (
               id, workspace_id, url, source_id, event_filter, headers, timeout_ms, max_retries,
               rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms,
               drain_policy, batch_size, batch_window_ms, transform_script,
               connect_timeout_ms, allow_insecure_tls
             ) VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
            [
              generateId('ep_'),
              endpoint.url,
              sourceId,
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
              http.value.connectTimeoutMs,
              http.value.allowInsecureTls ? 1 : 0,
            ],
          );
        }
      }
    }
  });

  console.log(`[hookrelay] Seeded ${config.sources.length} source(s) from config`);
}
