import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SCHEMA_SQL, CURRENT_SCHEMA_VERSION } from './schema.js';
import type { HookdashConfig } from '../types/index.js';

let db: Database.Database | null = null;

/**
 * Get or create the SQLite database connection.
 * Applies WAL mode and creates schema if needed.
 */
export function getDatabase(config?: HookdashConfig): Database.Database {
  if (db) return db;

  const dbPath = config?.database.path
    ? resolve(config.database.path)
    : resolve('./hookdash.db');

  // Ensure directory exists
  mkdirSync(dirname(dbPath), { recursive: true });

  db = new Database(dbPath);

  // Performance pragmas
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('cache_size = -20000'); // 20MB

  // Apply schema
  applySchema(db);

  console.log(`[hookdash] Database ready at ${dbPath}`);
  return db;
}

/**
 * Apply schema and run migrations.
 */
function applySchema(database: Database.Database): void {
  database.exec(SCHEMA_SQL);

  // Check current version
  const row = database.prepare(
    'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1'
  ).get() as { version: number } | undefined;

  const currentVersion = row?.version ?? 0;

  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    // Run migrations for each version
    runMigrations(database, currentVersion, CURRENT_SCHEMA_VERSION);

    // Update version
    database.prepare(
      'INSERT OR REPLACE INTO schema_version (version) VALUES (?)'
    ).run(CURRENT_SCHEMA_VERSION);
  }
}

/**
 * Run incremental migrations between versions.
 */
function runMigrations(
  database: Database.Database,
  fromVersion: number,
  _toVersion: number
): void {
  if (fromVersion < 2) {
    const columns = database
      .prepare('PRAGMA table_info(endpoints)')
      .all() as { name: string }[];
    const columnNames = new Set(columns.map((c) => c.name));

    if (!columnNames.has('rate_limit_count')) {
      database.exec('ALTER TABLE endpoints ADD COLUMN rate_limit_count INTEGER');
    }
    if (!columnNames.has('rate_limit_window_sec')) {
      database.exec('ALTER TABLE endpoints ADD COLUMN rate_limit_window_sec INTEGER');
    }
  }

  if (fromVersion < 3) {
    database.exec(
      'CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(status, next_retry_at, created_at)',
    );
  }

  if (fromVersion < 4) {
    const columns = database
      .prepare('PRAGMA table_info(endpoints)')
      .all() as { name: string }[];
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('transform_script')) {
      database.exec('ALTER TABLE endpoints ADD COLUMN transform_script TEXT');
    }
  }

  if (fromVersion < 5) {
    const columns = database
      .prepare('PRAGMA table_info(sources)')
      .all() as { name: string }[];
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('rate_limit_count')) {
      database.exec('ALTER TABLE sources ADD COLUMN rate_limit_count INTEGER');
    }
    if (!columnNames.has('rate_limit_window_sec')) {
      database.exec('ALTER TABLE sources ADD COLUMN rate_limit_window_sec INTEGER');
    }
  }

  if (fromVersion < 6) {
    const columns = database
      .prepare('PRAGMA table_info(endpoints)')
      .all() as { name: string }[];
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has('batch_size')) {
      database.exec('ALTER TABLE endpoints ADD COLUMN batch_size INTEGER');
    }
    if (!columnNames.has('batch_window_ms')) {
      database.exec('ALTER TABLE endpoints ADD COLUMN batch_window_ms INTEGER');
    }
  }
}

/**
 * Close the database connection.
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Seed the database with sources and endpoints from config.
 */
export function seedFromConfig(config: HookdashConfig): void {
  const database = getDatabase(config);

  const upsertSource = database.prepare(`
    INSERT INTO sources (id, name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, ?, 1)
    ON CONFLICT(name) DO UPDATE SET
      provider = excluded.provider,
      signing_secret = excluded.signing_secret,
      rate_limit_count = excluded.rate_limit_count,
      rate_limit_window_sec = excluded.rate_limit_window_sec,
      active = 1
  `);

  const getSource = database.prepare('SELECT id FROM sources WHERE name = ?');

  const upsertEndpoint = database.prepare(`
    INSERT INTO endpoints (id, url, source_id, event_filter, headers, timeout_ms, max_retries, rate_limit_count, rate_limit_window_sec, batch_size, batch_window_ms, transform_script)
    VALUES (lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `);

  const checkEndpoint = database.prepare(
    'SELECT id FROM endpoints WHERE url = ? AND source_id = ?'
  );

  const seedTransaction = database.transaction(() => {
    for (const source of config.sources) {
      upsertSource.run(
        source.name,
        source.provider,
        source.signing_secret ?? null,
        source.rate_limit?.count ?? null,
        source.rate_limit?.window_sec ?? null,
      );
      const sourceRow = getSource.get(source.name) as { id: string };

      for (const endpoint of source.endpoints) {
        const existing = checkEndpoint.get(endpoint.url, sourceRow.id);
        if (!existing) {
          upsertEndpoint.run(
            endpoint.url,
            sourceRow.id,
            endpoint.events ? JSON.stringify(endpoint.events) : null,
            endpoint.headers ? JSON.stringify(endpoint.headers) : null,
            endpoint.timeout_ms ?? config.delivery.default_timeout,
            endpoint.max_retries ?? config.delivery.default_max_retries,
            endpoint.rate_limit?.count ?? null,
            endpoint.rate_limit?.window_sec ?? null,
            endpoint.batch?.size ?? null,
            endpoint.batch?.window_ms ?? null,
            endpoint.transform ?? null,
          );
        }
      }
    }
  });

  seedTransaction();
  console.log(`[hookdash] Seeded ${config.sources.length} source(s) from config`);
}
