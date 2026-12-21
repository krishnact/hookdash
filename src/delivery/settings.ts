import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { deliverySettingsSchema } from '../config/schema.js';
import type { DeliveryConfig } from '../types/index.js';

export const DELIVERY_SETTINGS_KEY = 'delivery_settings';
export const settingsEvents = new EventEmitter();

export const DEFAULT_DELIVERY_SETTINGS: DeliveryConfig = {
  poll_interval: 1000,
  concurrency: 25,
  default_max_in_flight: 5,
  default_timeout: 30000,
  default_max_retries: 8,
  retry_base_delay_ms: 1000,
  retry_max_delay_ms: 3600000,
  retry_jitter_factor: 0.25,
  retry_backoff_multiplier: 2,
  circuit_failure_threshold: 5,
  circuit_cooldown_ms: 60000,
};

export interface DeliverySettingsState {
  settings: DeliveryConfig;
  defaults: DeliveryConfig;
  is_customized: boolean;
  updated_at: string | null;
}

function mergeBaseDefaults(base?: Partial<DeliveryConfig>): DeliveryConfig {
  return {
    ...DEFAULT_DELIVERY_SETTINGS,
    ...(base ?? {}),
  };
}

async function readOverrideRow(
  db: Pool,
): Promise<{ value: string; updated_at: string | Date } | undefined> {
  const res = await db.query<{ value: string; updated_at: string | Date }>(
    'SELECT value, updated_at FROM settings WHERE key = $1',
    [DELIVERY_SETTINGS_KEY],
  );
  return res.rows[0];
}

function formatUpdatedAt(val: string | Date | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

/**
 * Resolve effective delivery & retry settings.
 * Priority: PostgreSQL UI override → YAML config defaults → built-in defaults.
 */
export async function getDeliverySettingsState(
  db: Pool,
  configDefaults?: Partial<DeliveryConfig>,
): Promise<DeliverySettingsState> {
  const defaults = mergeBaseDefaults(configDefaults);
  const row = await readOverrideRow(db);

  if (!row) {
    return {
      settings: defaults,
      defaults,
      is_customized: false,
      updated_at: null,
    };
  }

  try {
    const parsedJson = JSON.parse(row.value) as Partial<DeliveryConfig>;
    const merged = { ...defaults, ...parsedJson };
    const validated = deliverySettingsSchema.safeParse(merged);
    if (validated.success) {
      return {
        settings: validated.data,
        defaults,
        is_customized: true,
        updated_at: formatUpdatedAt(row.updated_at),
      };
    }
  } catch {
    // Fall back to defaults if stored JSON is malformed
  }

  return {
    settings: defaults,
    defaults,
    is_customized: false,
    updated_at: null,
  };
}

export async function getDeliverySettings(
  db: Pool,
  configDefaults?: Partial<DeliveryConfig>,
): Promise<DeliveryConfig> {
  return (await getDeliverySettingsState(db, configDefaults)).settings;
}

export async function saveDeliverySettings(
  db: Pool,
  partial: Partial<DeliveryConfig>,
  configDefaults?: Partial<DeliveryConfig>,
): Promise<DeliverySettingsState> {
  const current = await getDeliverySettings(db, configDefaults);
  const merged = { ...current, ...partial };
  const parsed = deliverySettingsSchema.parse(merged);

  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = EXCLUDED.updated_at`,
    [DELIVERY_SETTINGS_KEY, JSON.stringify(parsed)],
  );

  const state = await getDeliverySettingsState(db, configDefaults);
  settingsEvents.emit('settings:updated', state.settings);
  await db.query("SELECT pg_notify('hookrelay_settings_updated', 'delivery')").catch(() => {});
  return state;
}

export async function resetDeliverySettings(
  db: Pool,
  configDefaults?: Partial<DeliveryConfig>,
): Promise<DeliverySettingsState> {
  await db.query('DELETE FROM settings WHERE key = $1', [DELIVERY_SETTINGS_KEY]);
  const state = await getDeliverySettingsState(db, configDefaults);
  settingsEvents.emit('settings:updated', state.settings);
  await db.query("SELECT pg_notify('hookrelay_settings_updated', 'delivery')").catch(() => {});
  return state;
}
