import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { randomBytes } from 'node:crypto';
import { SCHEMA_SQL } from './schema.js';
import type { HookRelayConfig } from '../types/index.js';
import { parseEndpointHttpSettings } from '../delivery/http-client.js';
import { parseArtifactName, parseArtifactNotes } from '../artifact-meta.js';
import { attachEndpointToDefaultRouter, attachSourceToDefaultRouter, ensureDefaultRouter } from '../default-router.js';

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

  const safeDisplay = url.replace(/:\/\/([^:]+):[^@]+@/, '://$1:***@');
  console.log(`[hookrelay] PostgreSQL ready (${safeDisplay}, pool max: ${maxPool})`);
  return pool;
}

/**
 * Create the PostgreSQL schema on an empty database.
 */
async function applySchema(pgPool: Pool): Promise<void> {
  await pgPool.query(SCHEMA_SQL);
  await pgPool.query(
    `INSERT INTO workspaces (id, slug, name, description, is_default)
     VALUES ('ws_default', 'default', 'Default', 'Default workspace for unqualified webhooks.', 1)
     ON CONFLICT (id) DO NOTHING`,
  );
  await ensureDefaultRouter(pgPool, 'ws_default');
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
      const sourceNotes = parseArtifactNotes(source.notes);
      if (!sourceNotes.ok) throw new Error(`Source ${source.name}: ${sourceNotes.error}`);
      const sourceRes = await client.query<{ id: string }>(
        `INSERT INTO sources (id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
         VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, 1)
         ON CONFLICT (workspace_id, name) DO UPDATE SET
           notes = EXCLUDED.notes,
           provider = EXCLUDED.provider,
           signing_secret = EXCLUDED.signing_secret,
           rate_limit_count = EXCLUDED.rate_limit_count,
           rate_limit_window_sec = EXCLUDED.rate_limit_window_sec
         RETURNING id`,
        [
          generateId('src_'),
          source.name,
          sourceNotes.value,
          source.provider,
          source.signing_secret ?? null,
          source.rate_limit?.count ?? null,
          source.rate_limit?.window_sec ?? null,
        ],
      );

      const sourceId = sourceRes.rows[0].id;
      await attachSourceToDefaultRouter(client, 'ws_default', sourceId);

      for (const endpoint of source.endpoints) {
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM endpoints WHERE workspace_id = $1 AND url = $2',
          ['ws_default', endpoint.url],
        );
        if (existing.rows[0]) {
          await attachEndpointToDefaultRouter(client, 'ws_default', existing.rows[0].id);
        } else {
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
          const endpointId = generateId('ep_');
          await client.query(
            `INSERT INTO endpoints (
               id, workspace_id, url, name, notes, event_filter, headers, timeout_ms, max_retries,
               rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms,
               drain_policy, batch_size, batch_window_ms, transform_script,
               connect_timeout_ms, allow_insecure_tls
             ) VALUES ($1, 'ws_default', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
            [
              endpointId,
              endpoint.url,
              endpointName.value,
              endpointNotes.value,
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
          await attachEndpointToDefaultRouter(client, 'ws_default', endpointId);
        }
      }
    }
  });

  console.log(`[hookrelay] Seeded ${config.sources.length} source(s) from config`);
}
