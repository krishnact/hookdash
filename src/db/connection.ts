import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { randomBytes } from 'node:crypto';
import { SCHEMA_SQL, CURRENT_SCHEMA_VERSION } from './schema.js';
import type { HookRelayConfig } from '../types/index.js';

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
 * Apply schema DDL and run incremental migrations.
 */
async function applySchema(pgPool: Pool): Promise<void> {
  await pgPool.query(SCHEMA_SQL);

  const res = await pgPool.query<{ version: number }>(
    'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1',
  );
  const currentVersion = res.rows[0]?.version ?? 0;

  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    await runMigrations(pgPool, currentVersion, CURRENT_SCHEMA_VERSION);
    await pgPool.query(
      'INSERT INTO schema_version (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
      [CURRENT_SCHEMA_VERSION],
    );
  }
}

async function runMigrations(
  pgPool: Pool,
  _fromVersion: number,
  _toVersion: number,
): Promise<void> {
  // v4: per-endpoint max_in_flight cap to isolate slow receivers
  await pgPool.query('ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS max_in_flight INTEGER');
  // v5: named source auth tokens (many-to-many with sources)
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      active SMALLINT NOT NULL DEFAULT 1,
      expires_at TIMESTAMPTZ,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS source_auth_tokens (
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      token_id TEXT NOT NULL REFERENCES auth_tokens(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (source_id, token_id)
    );
    CREATE INDEX IF NOT EXISTS idx_source_auth_tokens_token ON source_auth_tokens(token_id);
  `);
  // v6: per-endpoint queue drain policy (fifo | lifo | random)
  await pgPool.query("ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS drain_policy TEXT NOT NULL DEFAULT 'fifo'");
  // v9: artifact locking on sources & endpoints + rename 'view' role to 'operator'
  await pgPool.query(`
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS locked SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS unlocked_until TIMESTAMPTZ;
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS locked_by TEXT;
    ALTER TABLE sources ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS locked SMALLINT NOT NULL DEFAULT 0;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS unlocked_until TIMESTAMPTZ;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS locked_by TEXT;
    ALTER TABLE endpoints ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
    UPDATE users SET role = 'operator' WHERE role = 'view';
    ALTER TABLE users ALTER COLUMN role SET DEFAULT 'operator';
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('operator', 'admin'));

    ALTER TABLE oidc_providers DROP CONSTRAINT IF EXISTS oidc_providers_default_role_check;
    UPDATE oidc_providers SET default_role = 'operator' WHERE default_role = 'view';
    ALTER TABLE oidc_providers ALTER COLUMN default_role SET DEFAULT 'operator';
    ALTER TABLE oidc_providers ADD CONSTRAINT oidc_providers_default_role_check CHECK (default_role IN ('operator', 'admin'));
  `);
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
        `INSERT INTO sources (id, name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
         VALUES ($1, $2, $3, $4, $5, $6, 1)
         ON CONFLICT (name) DO UPDATE SET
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
          await client.query(
            `INSERT INTO endpoints (
               id, url, source_id, event_filter, headers, timeout_ms, max_retries,
               rate_limit_count, rate_limit_window_sec, max_in_flight, drain_policy, batch_size, batch_window_ms, transform_script
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              generateId('ep_'),
              endpoint.url,
              sourceId,
              endpoint.events ? JSON.stringify(endpoint.events) : null,
              endpoint.headers ? JSON.stringify(endpoint.headers) : null,
              endpoint.timeout_ms ?? config.delivery.default_timeout,
              endpoint.max_retries ?? config.delivery.default_max_retries,
              endpoint.rate_limit?.count ?? null,
              endpoint.rate_limit?.window_sec ?? null,
              endpoint.max_in_flight ?? null,
              endpoint.drain_policy ?? 'fifo',
              endpoint.batch?.size ?? null,
              endpoint.batch?.window_ms ?? null,
              endpoint.transform ?? null,
            ],
          );
        }
      }
    }
  });

  console.log(`[hookrelay] Seeded ${config.sources.length} source(s) from config`);
}
