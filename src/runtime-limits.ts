import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { z } from 'zod';

export const RUNTIME_LIMITS_KEY = 'runtime_limits';
export const runtimeLimitsEvents = new EventEmitter();

export interface RuntimeLimitsConfig {
  spool_pending_warn_threshold: number;
  spool_rejected_warn_threshold: number;
  spool_rejected_max_files: number;
  spool_rejected_retention_days: number;
  allow_webhook_loops: boolean;
  metrics_public: boolean;
  shutdown_pre_stop_ms: number;
  shutdown_drain_timeout_ms: number;
}

export interface RuntimeLimitsState {
  settings: RuntimeLimitsConfig;
  defaults: RuntimeLimitsConfig;
  is_customized: boolean;
  updated_at: string | null;
}

export const runtimeLimitsBaseSchema = z.object({
  spool_pending_warn_threshold: z.number().int().min(1).max(10_000_000),
  spool_rejected_warn_threshold: z.number().int().min(1).max(10_000_000),
  spool_rejected_max_files: z.number().int().min(0).max(10_000_000),
  spool_rejected_retention_days: z.number().int().min(0).max(3650),
  allow_webhook_loops: z.boolean(),
  metrics_public: z.boolean(),
  shutdown_pre_stop_ms: z.number().int().min(0).max(300_000),
  shutdown_drain_timeout_ms: z.number().int().min(0).max(600_000),
});

export const partialRuntimeLimitsSchema = runtimeLimitsBaseSchema.partial();

function parseEnvInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/**
 * Derive starting default runtime limits from environment variables.
 * These are only defaults — database overrides take precedence and apply live.
 */
export function getEnvDefaultRuntimeLimits(env: NodeJS.ProcessEnv = process.env): RuntimeLimitsConfig {
  return {
    spool_pending_warn_threshold: parseEnvInt(env, 'SPOOL_PENDING_WARN_THRESHOLD', 100_000, 1, 10_000_000),
    spool_rejected_warn_threshold: parseEnvInt(env, 'SPOOL_REJECTED_WARN_THRESHOLD', 100_000, 1, 10_000_000),
    spool_rejected_max_files: parseEnvInt(env, 'SPOOL_REJECTED_MAX_FILES', 200_000, 0, 10_000_000),
    spool_rejected_retention_days: parseEnvInt(env, 'SPOOL_REJECTED_RETENTION_DAYS', 7, 0, 3650),
    allow_webhook_loops: env.ALLOW_WEBHOOK_LOOPS === 'true',
    metrics_public: env.HOOKRELAY_METRICS_PUBLIC === 'true',
    shutdown_pre_stop_ms: parseEnvInt(env, 'SHUTDOWN_PRE_STOP_MS', 0, 0, 300_000),
    shutdown_drain_timeout_ms: parseEnvInt(env, 'SHUTDOWN_DRAIN_TIMEOUT_MS', 30_000, 0, 600_000),
  };
}

let liveLimitsCache: RuntimeLimitsConfig | null = null;

/**
 * Synchronous read of currently active runtime limits for hot paths
 * (webhook loop guard, /metrics visibility, graceful shutdown).
 */
export function getLiveRuntimeLimits(): RuntimeLimitsConfig {
  if (!liveLimitsCache) {
    liveLimitsCache = getEnvDefaultRuntimeLimits();
  }
  return liveLimitsCache;
}

export function setLiveRuntimeLimitsForTests(limits: RuntimeLimitsConfig | null): void {
  liveLimitsCache = limits;
}

function formatUpdatedAt(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

export async function getRuntimeLimitsState(db: Pool): Promise<RuntimeLimitsState> {
  const defaults = getEnvDefaultRuntimeLimits();
  const res = await db.query<{ value: string; updated_at: string | Date }>(
    'SELECT value, updated_at FROM settings WHERE key = $1',
    [RUNTIME_LIMITS_KEY],
  );
  const row = res.rows[0];
  if (!row) {
    return {
      settings: defaults,
      defaults,
      is_customized: false,
      updated_at: null,
    };
  }

  try {
    const parsedJson = JSON.parse(row.value) as Partial<RuntimeLimitsConfig>;
    const merged = { ...defaults, ...parsedJson };
    const validated = runtimeLimitsBaseSchema.safeParse(merged);
    if (validated.success) {
      return {
        settings: validated.data,
        defaults,
        is_customized: true,
        updated_at: formatUpdatedAt(row.updated_at),
      };
    }
  } catch {
    // Fall back to env defaults if stored JSON is malformed
  }

  return {
    settings: defaults,
    defaults,
    is_customized: false,
    updated_at: null,
  };
}

export async function initRuntimeLimits(db: Pool): Promise<RuntimeLimitsConfig> {
  const state = await getRuntimeLimitsState(db);
  liveLimitsCache = state.settings;
  runtimeLimitsEvents.emit('limits:updated', state.settings);
  return state.settings;
}

export async function saveRuntimeLimits(
  db: Pool,
  partial: Partial<RuntimeLimitsConfig>,
): Promise<RuntimeLimitsState> {
  const current = await getRuntimeLimitsState(db);
  const merged = { ...current.settings, ...partial };
  const validated = runtimeLimitsBaseSchema.parse(merged);

  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = EXCLUDED.updated_at`,
    [RUNTIME_LIMITS_KEY, JSON.stringify(validated)],
  );

  liveLimitsCache = validated;
  runtimeLimitsEvents.emit('limits:updated', validated);
  await db.query("SELECT pg_notify('hookrelay_runtime_limits', 'updated')").catch(() => {});

  return getRuntimeLimitsState(db);
}

export async function resetRuntimeLimits(db: Pool): Promise<RuntimeLimitsState> {
  await db.query('DELETE FROM settings WHERE key = $1', [RUNTIME_LIMITS_KEY]);
  const defaults = getEnvDefaultRuntimeLimits();
  liveLimitsCache = defaults;
  runtimeLimitsEvents.emit('limits:updated', defaults);
  await db.query("SELECT pg_notify('hookrelay_runtime_limits', 'reset')").catch(() => {});
  return {
    settings: defaults,
    defaults,
    is_customized: false,
    updated_at: null,
  };
}
