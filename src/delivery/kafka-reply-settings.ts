import type { Pool } from 'pg';
import { z } from 'zod';
import {
  getKafkaReplyConfig,
  kafkaReplyConfigFingerprint,
  loadKafkaReplyConfig,
  setLiveKafkaReplyConfig,
  startKafkaReplyPublisher,
  stopKafkaReplyPublisher,
  type KafkaReplyConfig,
} from './kafka-reply.js';

export const KAFKA_REPLY_SETTINGS_KEY = 'kafka_reply_settings';
export const KAFKA_REPLY_NOTIFY_CHANNEL = 'hookrelay_kafka_reply';

export const KAFKA_SASL_MECHANISMS = ['plain', 'scram-sha-256', 'scram-sha-512'] as const;
export type KafkaSaslMechanism = (typeof KAFKA_SASL_MECHANISMS)[number];

export interface KafkaReplyPublicSettings {
  enabled: boolean;
  brokers: string;
  client_id: string;
  ssl: boolean;
  sasl_mechanism: '' | KafkaSaslMechanism;
  sasl_username: string;
  has_password: boolean;
}

export interface KafkaReplySettingsState {
  settings: KafkaReplyPublicSettings;
  defaults: KafkaReplyPublicSettings;
  is_customized: boolean;
  source: 'settings' | 'env' | 'off';
  publishing: boolean;
  updated_at: string | null;
}

interface KafkaReplyStoredSettings {
  enabled: boolean;
  brokers: string[];
  client_id: string;
  ssl: boolean;
  sasl_mechanism: '' | KafkaSaslMechanism;
  sasl_username: string;
  sasl_password: string;
}

const brokerTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._:[\]-]+$/, 'Each broker must be a host:port value.');

export const kafkaReplySettingsWriteSchema = z.object({
  enabled: z.boolean().optional(),
  brokers: z.union([z.string().max(2000), z.array(brokerTokenSchema).max(20)]).optional(),
  client_id: z.string().trim().max(200).optional(),
  ssl: z.boolean().optional(),
  sasl_mechanism: z.union([z.enum(KAFKA_SASL_MECHANISMS), z.literal('')]).optional(),
  sasl_username: z.string().trim().max(200).optional(),
  sasl_password: z.string().max(500).optional(),
  clear_password: z.boolean().optional(),
});

export type KafkaReplySettingsWrite = z.infer<typeof kafkaReplySettingsWriteSchema>;

function parseBrokers(raw: string | string[] | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => item.trim()).filter(Boolean);
  }
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatUpdatedAt(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function envPublicDefaults(env: NodeJS.ProcessEnv = process.env): KafkaReplyPublicSettings {
  let config: KafkaReplyConfig | null = null;
  try {
    config = loadKafkaReplyConfig(env);
  } catch {
    config = null;
  }
  const mechanism = env.HOOKRELAY_KAFKA_SASL_MECHANISM?.trim().toLowerCase() ?? '';
  return {
    enabled: Boolean(config),
    brokers: (config?.brokers ?? parseBrokers(env.HOOKRELAY_KAFKA_BROKERS)).join(', '),
    client_id: env.HOOKRELAY_KAFKA_CLIENT_ID?.trim() || 'hookrelay-reply',
    ssl: ['1', 'true', 'yes'].includes((env.HOOKRELAY_KAFKA_SSL ?? '').trim().toLowerCase()),
    sasl_mechanism: KAFKA_SASL_MECHANISMS.includes(mechanism as KafkaSaslMechanism)
      ? (mechanism as KafkaSaslMechanism)
      : '',
    sasl_username: env.HOOKRELAY_KAFKA_SASL_USERNAME?.trim() ?? '',
    has_password: Boolean(env.HOOKRELAY_KAFKA_SASL_PASSWORD),
  };
}

function storedToPublic(stored: KafkaReplyStoredSettings): KafkaReplyPublicSettings {
  return {
    enabled: stored.enabled,
    brokers: stored.brokers.join(', '),
    client_id: stored.client_id,
    ssl: stored.ssl,
    sasl_mechanism: stored.sasl_mechanism,
    sasl_username: stored.sasl_username,
    has_password: stored.sasl_password.length > 0,
  };
}

function storedToConfig(stored: KafkaReplyStoredSettings): KafkaReplyConfig | null {
  if (!stored.enabled || stored.brokers.length === 0) return null;
  const config: KafkaReplyConfig = {
    brokers: stored.brokers,
    clientId: stored.client_id || 'hookrelay-reply',
    ssl: stored.ssl,
  };
  if (stored.sasl_mechanism) {
    if (!stored.sasl_username) {
      throw new Error('SASL username is required when a SASL mechanism is set.');
    }
    config.sasl = {
      mechanism: stored.sasl_mechanism,
      username: stored.sasl_username,
      password: stored.sasl_password,
    };
  }
  return config;
}

function parseStored(raw: string): KafkaReplyStoredSettings | null {
  try {
    const parsed = JSON.parse(raw) as Partial<KafkaReplyStoredSettings>;
    const brokers = parseBrokers(parsed.brokers);
    const mechanism = typeof parsed.sasl_mechanism === 'string' ? parsed.sasl_mechanism : '';
    return {
      enabled: Boolean(parsed.enabled),
      brokers,
      client_id: typeof parsed.client_id === 'string' && parsed.client_id.trim()
        ? parsed.client_id.trim()
        : 'hookrelay-reply',
      ssl: Boolean(parsed.ssl),
      sasl_mechanism: KAFKA_SASL_MECHANISMS.includes(mechanism as KafkaSaslMechanism)
        ? (mechanism as KafkaSaslMechanism)
        : '',
      sasl_username: typeof parsed.sasl_username === 'string' ? parsed.sasl_username : '',
      sasl_password: typeof parsed.sasl_password === 'string' ? parsed.sasl_password : '',
    };
  } catch {
    return null;
  }
}

async function readStoredRow(
  db: Pool,
): Promise<{ stored: KafkaReplyStoredSettings; updated_at: string | null } | null> {
  const res = await db.query<{ value: string; updated_at: string | Date }>(
    'SELECT value, updated_at FROM settings WHERE key = $1',
    [KAFKA_REPLY_SETTINGS_KEY],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  const stored = parseStored(row.value);
  if (!stored) return null;
  return { stored, updated_at: formatUpdatedAt(row.updated_at) };
}

function validateBrokers(brokers: string[]): string[] {
  if (brokers.length > 20) {
    throw new Error('At most 20 Kafka brokers can be configured.');
  }
  for (const broker of brokers) {
    const parsed = brokerTokenSchema.safeParse(broker);
    if (!parsed.success) {
      throw new Error(`Invalid Kafka broker "${broker}". Use host:port.`);
    }
  }
  return brokers;
}

function mergeStored(
  current: KafkaReplyStoredSettings,
  patch: KafkaReplySettingsWrite,
): KafkaReplyStoredSettings {
  const brokers = patch.brokers !== undefined ? validateBrokers(parseBrokers(patch.brokers)) : current.brokers;
  const next: KafkaReplyStoredSettings = {
    enabled: patch.enabled ?? current.enabled,
    brokers,
    client_id: patch.client_id !== undefined ? patch.client_id.trim() || 'hookrelay-reply' : current.client_id,
    ssl: patch.ssl ?? current.ssl,
    sasl_mechanism: patch.sasl_mechanism ?? current.sasl_mechanism,
    sasl_username: patch.sasl_username !== undefined ? patch.sasl_username.trim() : current.sasl_username,
    sasl_password: current.sasl_password,
  };

  if (patch.clear_password) {
    next.sasl_password = '';
  } else if (patch.sasl_password !== undefined && patch.sasl_password.length > 0) {
    next.sasl_password = patch.sasl_password;
  }

  if (next.enabled && next.brokers.length === 0) {
    throw new Error('Add at least one Kafka broker before enabling reply publishing.');
  }
  if (next.sasl_mechanism && !next.sasl_username) {
    throw new Error('SASL username is required when a SASL mechanism is set.');
  }
  if (!next.sasl_mechanism) {
    next.sasl_username = patch.sasl_username !== undefined ? next.sasl_username : next.sasl_username;
  }
  return next;
}

function envStoredFallback(env: NodeJS.ProcessEnv = process.env): KafkaReplyStoredSettings {
  const defaults = envPublicDefaults(env);
  return {
    enabled: defaults.enabled,
    brokers: parseBrokers(defaults.brokers),
    client_id: defaults.client_id,
    ssl: defaults.ssl,
    sasl_mechanism: defaults.sasl_mechanism,
    sasl_username: defaults.sasl_username,
    sasl_password: env.HOOKRELAY_KAFKA_SASL_PASSWORD ?? '',
  };
}

export function resolveKafkaReplyConfigFromStored(
  stored: KafkaReplyStoredSettings | null,
  env: NodeJS.ProcessEnv = process.env,
): KafkaReplyConfig | null {
  if (stored) return storedToConfig(stored);
  try {
    return loadKafkaReplyConfig(env);
  } catch (err) {
    console.error(`[hookrelay] Kafka reply publisher disabled: ${(err as Error).message}`);
    return null;
  }
}

export async function getKafkaReplySettingsState(db: Pool): Promise<KafkaReplySettingsState> {
  const defaults = envPublicDefaults();
  const row = await readStoredRow(db);
  if (!row) {
    const publishing = resolveKafkaReplyConfigFromStored(null) !== null;
    return {
      settings: defaults,
      defaults,
      is_customized: false,
      source: publishing ? 'env' : 'off',
      publishing,
      updated_at: null,
    };
  }

  const publishing = storedToConfig(row.stored) !== null;
  return {
    settings: storedToPublic(row.stored),
    defaults,
    is_customized: true,
    source: publishing ? 'settings' : 'off',
    publishing,
    updated_at: row.updated_at,
  };
}

export async function applyKafkaReplySettings(db: Pool): Promise<KafkaReplyConfig | null> {
  try {
    const row = await readStoredRow(db);
    const next = resolveKafkaReplyConfigFromStored(row?.stored ?? null);
    const previous = getKafkaReplyConfig();
    const changed = kafkaReplyConfigFingerprint(previous) !== kafkaReplyConfigFingerprint(next);
    setLiveKafkaReplyConfig(next);
    if (changed) {
      await stopKafkaReplyPublisher();
      void startKafkaReplyPublisher();
    }
    return next;
  } catch (err) {
    console.warn(`[hookrelay] Could not reload Kafka reply settings: ${(err as Error).message}`);
    return getKafkaReplyConfig();
  }
}

export async function initKafkaReplySettings(db: Pool): Promise<KafkaReplyConfig | null> {
  return applyKafkaReplySettings(db);
}

export async function saveKafkaReplySettings(
  db: Pool,
  patch: KafkaReplySettingsWrite,
): Promise<KafkaReplySettingsState> {
  const existing = await readStoredRow(db);
  const current = existing?.stored ?? envStoredFallback();
  const next = mergeStored(current, patch);

  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = EXCLUDED.updated_at`,
    [KAFKA_REPLY_SETTINGS_KEY, JSON.stringify(next)],
  );

  await applyKafkaReplySettings(db);
  await db.query(`SELECT pg_notify('${KAFKA_REPLY_NOTIFY_CHANNEL}', 'updated')`).catch(() => {});
  return getKafkaReplySettingsState(db);
}

export async function resetKafkaReplySettings(db: Pool): Promise<KafkaReplySettingsState> {
  await db.query('DELETE FROM settings WHERE key = $1', [KAFKA_REPLY_SETTINGS_KEY]);
  await applyKafkaReplySettings(db);
  await db.query(`SELECT pg_notify('${KAFKA_REPLY_NOTIFY_CHANNEL}', 'reset')`).catch(() => {});
  return getKafkaReplySettingsState(db);
}

export async function buildKafkaReplyTestConfig(
  db: Pool,
  patch: KafkaReplySettingsWrite,
): Promise<KafkaReplyConfig> {
  const existing = await readStoredRow(db);
  const current = existing?.stored ?? envStoredFallback();
  const merged = mergeStored(
    { ...current, enabled: false },
    { ...patch, enabled: false },
  );
  if (merged.brokers.length === 0) {
    throw new Error('Add at least one Kafka broker to test the connection.');
  }
  const config = storedToConfig({ ...merged, enabled: true });
  if (!config) {
    throw new Error('Kafka reply settings are incomplete.');
  }
  return config;
}
