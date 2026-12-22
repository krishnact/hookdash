import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { retentionSettingsBaseSchema } from '../config/schema.js';
import type { HookRelayConfig, RetentionConfig } from '../types/index.js';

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

function mergeBaseDefaults(base?: Partial<RetentionConfig>): RetentionConfig {
  return {
    ...DEFAULT_RETENTION_SETTINGS,
    ...(base ?? {}),
  };
}

export async function getRetentionSettingsRecord(
  db: Pool,
  configDefaults?: Partial<RetentionConfig>,
): Promise<Omit<RetentionSettingsState, 'status'>> {
  const defaults = mergeBaseDefaults(configDefaults);
  const res = await db.query<{ value: string; updated_at: Date | string }>(
    'SELECT value, updated_at FROM settings WHERE key = $1',
    [RETENTION_SETTINGS_KEY],
  );
  const row = res.rows[0];

  if (!row) {
    return { settings: defaults, defaults, is_customized: false, updated_at: null };
  }

  try {
    const parsedJson = JSON.parse(row.value) as Partial<RetentionConfig>;
    const validated = retentionSettingsBaseSchema.safeParse({ ...defaults, ...parsedJson });
    if (validated.success) {
      return {
        settings: validated.data,
        defaults,
        is_customized: true,
        updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      };
    }
  } catch {
    // Fall back to defaults
  }

  return { settings: defaults, defaults, is_customized: false, updated_at: null };
}

export async function getRetentionSettings(
  db: Pool,
  configDefaults?: Partial<RetentionConfig>,
): Promise<RetentionConfig> {
  return (await getRetentionSettingsRecord(db, configDefaults)).settings;
}

export async function saveRetentionSettings(
  db: Pool,
  partial: Partial<RetentionConfig>,
  configDefaults?: Partial<RetentionConfig>,
): Promise<Omit<RetentionSettingsState, 'status'>> {
  const current = await getRetentionSettings(db, configDefaults);
  const parsed = retentionSettingsBaseSchema.parse({ ...current, ...partial });

  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = EXCLUDED.updated_at`,
    [RETENTION_SETTINGS_KEY, JSON.stringify(parsed)],
  );

  const record = await getRetentionSettingsRecord(db, configDefaults);
  retentionEvents.emit('retention:updated', record.settings);
  return record;
}

export async function resetRetentionSettings(
  db: Pool,
  configDefaults?: Partial<RetentionConfig>,
): Promise<Omit<RetentionSettingsState, 'status'>> {
  await db.query('DELETE FROM settings WHERE key = $1', [RETENTION_SETTINGS_KEY]);
  const record = await getRetentionSettingsRecord(db, configDefaults);
  retentionEvents.emit('retention:updated', record.settings);
  return record;
}

/**
 * Background retention cleaner for PostgreSQL 19.
 * Uses REPACK (CONCURRENTLY) when available, falling back to VACUUM ANALYZE.
 */
export class RetentionCleaner {
  private db: Pool;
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

  constructor(db: Pool, config: HookRelayConfig) {
    this.db = db;
    this.configDefaults = config.retention;
  }

  async getStatus(): Promise<RetentionRunStatus> {
    const [countRes, sizeRes] = await Promise.all([
      this.db.query<{ count: string }>('SELECT COUNT(id)::text AS count FROM events'),
      this.db
        .query<{ size: string }>('SELECT pg_database_size(current_database())::text AS size')
        .catch(() => ({ rows: [{ size: '' }] })),
    ]);

    const sizeRaw = sizeRes.rows[0]?.size;
    return {
      last_run_at: this.lastRunAt,
      last_deleted_events: this.lastDeletedEvents,
      last_vacuumed_at: this.lastVacuumedAt,
      db_size_bytes: sizeRaw ? Number(sizeRaw) : null,
      total_events: Number(countRes.rows[0]?.count ?? 0),
    };
  }

  async getState(): Promise<RetentionSettingsState> {
    const [record, status] = await Promise.all([
      getRetentionSettingsRecord(this.db, this.configDefaults),
      this.getStatus(),
    ]);
    return { ...record, status };
  }

  async start(): Promise<void> {
    if (this.intervalId) return;
    retentionEvents.on('retention:updated', this.onSettingsUpdated);
    const settings = await getRetentionSettings(this.db, this.configDefaults);
    this.schedule(settings.cleanup_interval_minutes * 60_000);
    console.log(
      `[hookrelay-retention] Started PostgreSQL cleanup scheduler (enabled: ${settings.enabled}, keep: ${settings.retention_days}d, every: ${settings.cleanup_interval_minutes}m)`,
    );
  }

  private schedule(intervalMs: number): void {
    if (this.intervalId && this.currentIntervalMs === intervalMs) return;
    if (this.intervalId) clearInterval(this.intervalId);
    this.currentIntervalMs = intervalMs;
    this.intervalId = setInterval(() => {
      void (async () => {
        const settings = await getRetentionSettings(this.db, this.configDefaults);
        if (!settings.enabled) return;
        await this.runCleanup({ vacuum: false, force: false });
      })().catch((err) => {
        console.error('[hookrelay-retention] Cleanup error:', err);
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
      console.log('[hookrelay-retention] Stopped cleanup scheduler');
    }
  }

  async runCleanup(options: { vacuum?: boolean; force?: boolean } = {}): Promise<RetentionRunResult> {
    if (this.isRunning) {
      throw new Error('Cleanup is already running');
    }

    const settings = await getRetentionSettings(this.db, this.configDefaults);
    const cutoffIso = new Date(Date.now() - settings.retention_days * 86_400_000).toISOString();

    if (!settings.enabled && !options.force) {
      const status = await this.getStatus();
      return {
        deleted_events: 0,
        batches: 0,
        vacuumed: false,
        cutoff_utc: cutoffIso,
        ran_at: new Date().toISOString(),
        db_size_bytes: status.db_size_bytes,
        total_events: status.total_events,
      };
    }

    this.isRunning = true;
    try {
      const keepDead = settings.keep_dead_letter;
      const batchSize = settings.batch_size;
      const maxBatches = 100;

      let totalDeleted = 0;
      let batches = 0;

      while (batches < maxBatches) {
        const res = await this.db.query(
          `DELETE FROM events
           WHERE id IN (
             SELECT e.id FROM events e
             WHERE e.received_at < $1::timestamptz
               AND NOT EXISTS (
                 SELECT 1 FROM deliveries d
                 WHERE d.event_id = e.id AND d.status IN ('pending', 'retrying', 'transform_failed')
               )
               AND ($2::boolean = FALSE OR NOT EXISTS (
                 SELECT 1 FROM deliveries d
                 WHERE d.event_id = e.id AND d.status = 'dead'
               ))
             ORDER BY e.received_at ASC
             LIMIT $3
           )`,
          [cutoffIso, keepDead, batchSize],
        );

        const changes = res.rowCount ?? 0;
        totalDeleted += changes;
        batches++;
        if (changes < batchSize) break;
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }

      if (totalDeleted > 0) {
        console.log(
          `[hookrelay-retention] Pruned ${totalDeleted} event(s) older than ${cutoffIso} (${batches} batch${batches === 1 ? '' : 'es'})`,
        );
      }

      await this.db.query(`DELETE FROM router_dedupe_keys WHERE expires_at <= NOW()`);

      let vacuumed = false;
      if (options.vacuum) {
        try {
          await this.db.query('REPACK (CONCURRENTLY) events');
          await this.db.query('REPACK (CONCURRENTLY) deliveries');
        } catch {
          await this.db.query('VACUUM ANALYZE events');
          await this.db.query('VACUUM ANALYZE deliveries');
        }
        this.lastVacuumedAt = new Date().toISOString();
        vacuumed = true;
        console.log('[hookrelay-retention] Compacted PostgreSQL tables');
      }

      const ranAt = new Date().toISOString();
      this.lastRunAt = ranAt;
      this.lastDeletedEvents = totalDeleted;

      const status = await this.getStatus();
      return {
        deleted_events: totalDeleted,
        batches,
        vacuumed,
        cutoff_utc: cutoffIso,
        ran_at: ranAt,
        db_size_bytes: status.db_size_bytes,
        total_events: status.total_events,
      };
    } finally {
      this.isRunning = false;
    }
  }
}
