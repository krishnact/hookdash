import { randomBytes } from 'node:crypto';
import { Pool, type Pool as PgPool } from 'pg';

export const CRON_DB_ROLE = 'hookrelay_cron';

let cronPool: Pool | null = null;

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function parseDatabaseUrl(url: string): URL {
  return new URL(url);
}

function cronPasswordFromEnv(databaseUrl: string): string {
  const fromEnv = process.env.HOOKRELAY_CRON_PASSWORD?.trim();
  if (fromEnv) return fromEnv;
  const parsed = parseDatabaseUrl(databaseUrl);
  if (parsed.password) return decodeURIComponent(parsed.password);
  return randomBytes(24).toString('hex');
}

function cronConnectionString(databaseUrl: string, password: string): string {
  const parsed = parseDatabaseUrl(databaseUrl);
  parsed.username = CRON_DB_ROLE;
  parsed.password = password;
  return parsed.toString();
}

export function getCronPool(): Pool {
  if (!cronPool) {
    throw new Error('Cron PostgreSQL pool has not been initialized. Call initCronRole() first.');
  }
  return cronPool;
}

export async function initCronRole(ownerPool: PgPool, databaseUrl: string): Promise<Pool> {
  if (cronPool) {
    await cronPool.end().catch(() => {});
    cronPool = null;
  }

  const password = cronPasswordFromEnv(databaseUrl);
  const dbNameRes = await ownerPool.query<{ name: string }>('SELECT current_database() AS name');
  const dbName = dbNameRes.rows[0]?.name;
  if (!dbName) {
    throw new Error('Could not resolve the current PostgreSQL database name for the cron role.');
  }

  try {
    await ownerPool.query(`
      DO $$
      BEGIN
        CREATE ROLE ${CRON_DB_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      EXCEPTION
        WHEN duplicate_object THEN NULL;
      END
      $$;
    `);
    await ownerPool.query(
      `ALTER ROLE ${CRON_DB_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${quoteLiteral(password)}`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not create restricted cron role ${CRON_DB_ROLE}. The DATABASE_URL user must be allowed to CREATE ROLE. ${message}`,
    );
  }

  await ownerPool.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${CRON_DB_ROLE}`);
  await ownerPool.query(`GRANT USAGE ON SCHEMA public TO ${CRON_DB_ROLE}`);
  await ownerPool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${CRON_DB_ROLE}`);
  await ownerPool.query(`
    GRANT SELECT ON
      workspaces, sources, endpoints, routers, router_sources, router_endpoints,
      events, deliveries, delivery_attempts
    TO ${CRON_DB_ROLE}
  `);
  await ownerPool.query(`GRANT DELETE ON events TO ${CRON_DB_ROLE}`);
  await ownerPool.query(`GRANT UPDATE (active) ON endpoints TO ${CRON_DB_ROLE}`);
  await ownerPool.query(`
    GRANT UPDATE (status, next_retry_at, last_error, completed_at, locked_by, locked_at, lock_token)
    ON deliveries TO ${CRON_DB_ROLE}
  `);

  cronPool = new Pool({
    connectionString: cronConnectionString(databaseUrl, password),
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  cronPool.on('error', (err) => {
    console.error('[hookrelay-cron] Unexpected cron PostgreSQL pool error:', err.message);
  });
  await cronPool.query('SELECT 1');
  console.log(`[hookrelay-cron] SQL jobs run as restricted role ${CRON_DB_ROLE} (DELETE allowed on events only)`);
  return cronPool;
}

export async function closeCronPool(): Promise<void> {
  if (!cronPool) return;
  const active = cronPool;
  cronPool = null;
  await active.end();
}
