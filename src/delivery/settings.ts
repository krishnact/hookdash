import { EventEmitter } from 'node:events';
import type { Database } from 'better-sqlite3';
import { deliverySettingsSchema } from '../config/schema.js';
import type { DeliveryConfig } from '../types/index.js';

export const DELIVERY_SETTINGS_KEY = 'delivery_settings';
export const settingsEvents = new EventEmitter();

export const DEFAULT_DELIVERY_SETTINGS: DeliveryConfig = {
  poll_interval: 1000,
  concurrency: 25,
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

function readOverrideRow(db: Database): { value: string; updated_at: string } | undefined {
  return db
    .prepare('SELECT value, updated_at FROM settings WHERE key = ?')
    .get(DELIVERY_SETTINGS_KEY) as { value: string; updated_at: string } | undefined;
}

/**
 * Resolve effective delivery & retry settings.
 * Priority: SQLite UI override → YAML config defaults → built-in defaults.
 */
export function getDeliverySettingsState(
  db: Database,
  configDefaults?: Partial<DeliveryConfig>,
): DeliverySettingsState {
  const defaults = mergeBaseDefaults(configDefaults);
  const row = readOverrideRow(db);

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
        updated_at: row.updated_at,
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

export function getDeliverySettings(
  db: Database,
  configDefaults?: Partial<DeliveryConfig>,
): DeliveryConfig {
  return getDeliverySettingsState(db, configDefaults).settings;
}

export function saveDeliverySettings(
  db: Database,
  partial: Partial<DeliveryConfig>,
  configDefaults?: Partial<DeliveryConfig>,
): DeliverySettingsState {
  const current = getDeliverySettings(db, configDefaults);
  const merged = { ...current, ...partial };
  const parsed = deliverySettingsSchema.parse(merged);

  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(DELIVERY_SETTINGS_KEY, JSON.stringify(parsed));

  const state = getDeliverySettingsState(db, configDefaults);
  settingsEvents.emit('settings:updated', state.settings);
  return state;
}

export function resetDeliverySettings(
  db: Database,
  configDefaults?: Partial<DeliveryConfig>,
): DeliverySettingsState {
  db.prepare('DELETE FROM settings WHERE key = ?').run(DELIVERY_SETTINGS_KEY);
  const state = getDeliverySettingsState(db, configDefaults);
  settingsEvents.emit('settings:updated', state.settings);
  return state;
}
