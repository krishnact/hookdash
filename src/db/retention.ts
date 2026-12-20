import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Database } from 'better-sqlite3';
import { retentionSettingsBaseSchema } from '../config/schema.js';
import type { HookdashConfig, RetentionConfig } from '../types/index.js';

export const RETENTION_SETTINGS_KEY = 'retention_settings';
export const retentionEvents = new EventEmitter();

export const DEFAULT_RETENTION_SETTINGS: RetentionConfig = {
  enabled: true,
  retention_days: 30,
  keep_dead_letter: true,
  cleanup_interval_minutes: 60,
  batch_size: 500,
};

export interface RetentionSettingsState {
  settings: RetentionConfig;
  defaults: RetentionConfig;
  is_customized: boolean;
  updated_at: string | null;
  status: RetentionRunStatus;
}

export interface RetentionRunStatus {
  last_run_at: string | null;
  last_deleted_events: number;
  last_vacuumed_at: string | null;
  db_size_bytes: number | null;
  total_events: number;
}

export interface RetentionRunResult {
  deleted_events: number;
  batches: number;
  vacuumed: boolean;
  cutoff_utc: string;
  ran_at: string;
  db_size_bytes: number | null;
  total_events: number;
}

/**
 * Format a Date in SQLite's datetime('now') UTC format: "YYYY-MM-DD HH:MM:SS".
 */
export function toSqliteUtcTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function mergeBaseDefaults(base?: Partial<RetentionConfig>): RetentionConfig {
  return {
    ...DEFAULT_RETENTION_SETTINGS,
    ...(base ?? {}),
  };
}

export function getRetentionSettingsRecord(
  db: Database,
  configDefaults?: Partial<RetentionConfig>,
): Omit<RetentionSettingsState, 'status'> {
  const defaults = mergeBaseDefaults(configDefaults);
  const row = db
    .prepare('SELECT value, updated_at FROM settings WHERE key = ?')
    .get(RETENTION_SETTINGS_KEY) as { value: string; updated_at: string } | undefined;

  if (!row) {
    return {
      settings: defaults,
      defaults,
      is_customized: false,
      updated_at: null,
    };
  }

  try {
    const parsedJson = JSON.parse(row.value) as Partial<RetentionConfig>;
    const validated = retentionSettingsBaseSchema.safeParse({ ...defaults, ...parsedJson });
    if (validated.success) {
      return {
        settings: validated.data,
        defaults,
        is_customized: true,
        updated_at: row.updated_at,
      };
    }
  } catch {
    // Malformed JSON falls back to defaults
  }

  return {
    settings: defaults,
    defaults,
    is_customized: false,
    updated_at: null,
  };
}

export function getRetentionSettings(
  db: Database,
  configDefaults?: Partial<RetentionConfig>,
): RetentionConfig {
  return getRetentionSettingsRecord(db, configDefaults).settings;
}

export function saveRetentionSettings(
  db: Database,
  partial: Partial<RetentionConfig>,
  configDefaults?: Partial<RetentionConfig>,
): Omit<RetentionSettingsState, 'status'> {
  const current = getRetentionSettings(db, configDefaults);
  const parsed = retentionSettingsBaseSchema.parse({ ...current, ...partial });

  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(RETENTION_SETTINGS_KEY, JSON.stringify(parsed));

  const record = getRetentionSettingsRecord(db, configDefaults);
  retentionEvents.emit('retention:updated', record.settings);
  return record;
}

export function resetRetentionSettings(
  db: Database,
  configDefaults?: Partial<RetentionConfig>,
): Omit<RetentionSettingsState, 'status'> {
  db.prepare('DELETE FROM settings WHERE key = ?').run(RETENTION_SETTINGS_KEY);
  const record = getRetentionSettingsRecord(db, configDefaults);
  retentionEvents.emit('retention:updated', record.settings);
  return record;
}

function getDbFileSizeBytes(dbPath?: string): number | null {
  if (!dbPath || dbPath === ':memory:') return null;
  try {
    const resolved = resolve(dbPath);
    let total = statSync(resolved).size;
    // Include WAL file if present
    try {
      total += statSync(`${resolved}-wal`).size;
    } catch {
      // No WAL file
    }
    return total;
  } catch {
    return null;
  }
}

/**
 * Background cleaner that deletes expired webhook events in small batches,
 * cascading to their deliveries while protecting pending/retrying (and optionally
 * dead-letter) events.
 */
export class RetentionCleaner {
  private db: Database;
  private dbPath: string;
  private configDefaults: RetentionConfig;
  private intervalId: NodeJS.Timeout | null = null;
  private currentIntervalMs = 0;
  private isRunning = false;
  private lastRunAt: string | null = null;
  private lastDeletedEvents = 0;
  private lastVacuumedAt: string | null = null;

  private readonly onSettingsUpdated = (next: RetentionConfig): void => {
    if (this.intervalId) {
      this.schedule(next.cleanup_interval_minutes * 60_000);
    }
  };

  constructor(db: Database, config: HookdashConfig) {
    this.db = db;
    this.dbPath = config.database.path;
    this.configDefaults = config.retention;
  }

  getStatus(): RetentionRunStatus {
    const countRow = this.db.prepare('SELECT COUNT(id) AS count FROM events').get() as
      | { count: number }
      | undefined;

    return {
      last_run_at: this.lastRunAt,
      last_deleted_events: this.lastDeletedEvents,
      last_vacuumed_at: this.lastVacuumedAt,
      db_size_bytes: getDbFileSizeBytes(this.dbPath),
      total_events: countRow?.count ?? 0,
    };
  }

  getState(): RetentionSettingsState {
    return {
      ...getRetentionSettingsRecord(this.db, this.configDefaults),
      status: this.getStatus(),
    };
  }

  start(): void {
    if (this.intervalId) return;
    retentionEvents.on('retention:updated', this.onSettingsUpdated);
    const settings = getRetentionSettings(this.db, this.configDefaults);
    this.schedule(settings.cleanup_interval_minutes * 60_000);
    console.log(
      `[hookdash-retention] Started cleanup scheduler (enabled: ${settings.enabled}, keep: ${settings.retention_days}d, every: ${settings.cleanup_interval_minutes}m)`,
    );
  }

  private schedule(intervalMs: number): void {
    if (this.intervalId && this.currentIntervalMs === intervalMs) return;
    if (this.intervalId) {
      clearInterval(this.intervalId);
    }
    this.currentIntervalMs = intervalMs;
    this.intervalId = setInterval(() => {
      const settings = getRetentionSettings(this.db, this.configDefaults);
      if (!settings.enabled) return;
      void this.runCleanup({ vacuum: false, force: false }).catch((err) => {
        console.error('[hookdash-retention] Cleanup error:', err);
      });
    }, intervalMs);
    this.intervalId.unref?.();
  }

  stop(): void {
    retentionEvents.off('retention:updated', this.onSettingsUpdated);
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      this.currentIntervalMs = 0;
      console.log('[hookdash-retention] Stopped cleanup scheduler');
    }
  }

  async runCleanup(options: { vacuum?: boolean; force?: boolean } = {}): Promise<RetentionRunResult> {
    if (this.isRunning) {
      throw new Error('Cleanup is already running');
    }

    const settings = getRetentionSettings(this.db, this.configDefaults);
    if (!settings.enabled && !options.force) {
      const status = this.getStatus();
      return {
        deleted_events: 0,
        batches: 0,
        vacuumed: false,
        cutoff_utc: toSqliteUtcTimestamp(new Date(Date.now() - settings.retention_days * 86_400_000)),
        ran_at: new Date().toISOString(),
        db_size_bytes: status.db_size_bytes,
        total_events: status.total_events,
      };
    }

    this.isRunning = true;
    try {
      const cutoffUtc = toSqliteUtcTimestamp(
        new Date(Date.now() - settings.retention_days * 86_400_000),
      );
      const keepDeadInt = settings.keep_dead_letter ? 1 : 0;
      const batchSize = settings.batch_size;
      const maxBatches = 100; // Safety cap per run

      const deleteBatchStmt = this.db.prepare(`
        DELETE FROM events
        WHERE id IN (
          SELECT e.id FROM events e
          WHERE e.received_at < ?
            AND NOT EXISTS (
              SELECT 1 FROM deliveries d
              WHERE d.event_id = e.id AND d.status IN ('pending', 'retrying')
            )
            AND (? = 0 OR NOT EXISTS (
              SELECT 1 FROM deliveries d
              WHERE d.event_id = e.id AND d.status = 'dead'
            ))
          ORDER BY e.received_at ASC
          LIMIT ?
        )
      `);

      let totalDeleted = 0;
      let batches = 0;

      while (batches < maxBatches) {
        const res = deleteBatchStmt.run(cutoffUtc, keepDeadInt, batchSize);
        const changes = Number(res.changes ?? 0);
        totalDeleted += changes;
        batches++;

        if (changes < batchSize) break;
        // Yield to the event loop between batches so webhook ingestion/delivery stay responsive
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }

      if (totalDeleted > 0) {
        try {
          this.db.pragma('wal_checkpoint(PASSIVE)');
        } catch {
          // Non-fatal
        }
        console.log(
          `[hookdash-retention] Pruned ${totalDeleted} event(s) older than ${cutoffUtc} UTC (${batches} batch${batches === 1 ? '' : 'es'})`,
        );
      }

      let vacuumed = false;
      if (options.vacuum) {
        this.db.exec('VACUUM');
        this.lastVacuumedAt = new Date().toISOString();
        vacuumed = true;
        console.log('[hookdash-retention] Compacted SQLite database (VACUUM)');
      }

      const ranAt = new Date().toISOString();
      this.lastRunAt = ranAt;
      this.lastDeletedEvents = totalDeleted;

      const status = this.getStatus();
      return {
        deleted_events: totalDeleted,
        batches,
        vacuumed,
        cutoff_utc: cutoffUtc,
        ran_at: ranAt,
        db_size_bytes: status.db_size_bytes,
        total_events: status.total_events,
      };
    } finally {
      this.isRunning = false;
    }
  }
}
