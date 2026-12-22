import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { configSchema } from './schema.js';
import type { HookRelayConfig } from '../types/index.js';

/**
 * Interpolate ${ENV_VAR} references in strings with actual env values.
 */
function interpolateEnvVars(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([^}]+)\}/g, (_, envKey: string) => {
      const envValue = process.env[envKey.trim()];
      if (envValue === undefined) {
        console.warn(`[hookrelay] Warning: Environment variable "${envKey}" is not set`);
        return '';
      }
      return envValue;
    });
  }
  if (Array.isArray(value)) {
    return value.map(interpolateEnvVars);
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = interpolateEnvVars(v);
    }
    return result;
  }
  return value;
}

/**
 * Search for config file in standard locations.
 */
function findConfigFile(customPath?: string): string | null {
  if (customPath) {
    const resolved = resolve(customPath);
    if (!existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    if (!statSync(resolved).isFile()) {
      throw new Error(`Config path is not a file: ${resolved}`);
    }
    return resolved;
  }

  const candidates = [
    resolve('hookrelay.config.yml'),
    resolve('hookrelay.config.yaml'),
    resolve('.hookrelay.yml'),
  ];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (statSync(candidate).isFile()) return candidate;
    console.warn(`[hookrelay] Warning: Skipping "${candidate}" because it is a directory, not a file (if using Docker, ensure hookrelay.config.yml exists on the host before mounting).`);
  }

  return null;
}

/**
 * LOG_* environment variables override the YAML `logging` block.
 * `LOG_FORMAT=one-line` is accepted as an alias of `pretty`.
 */
function applyLoggingEnv(rawConfig: Record<string, unknown>): void {
  const logging = { ...((rawConfig.logging as Record<string, unknown> | undefined) ?? {}) };
  const rotate = { ...((logging.rotate as Record<string, unknown> | undefined) ?? {}) };
  let touched = false;

  const level = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (level) {
    logging.level = level;
    touched = true;
  }

  const format = process.env.LOG_FORMAT?.trim().toLowerCase();
  if (format) {
    logging.format = format === 'one-line' || format === 'oneline' || format === 'pretty' ? 'pretty' : format;
    touched = true;
  }

  const file = process.env.LOG_FILE?.trim();
  if (file) {
    logging.file = file;
    touched = true;
  }

  const size = process.env.LOG_ROTATE_SIZE?.trim();
  if (size) {
    rotate.size = /^\d+(\.\d+)?$/.test(size) ? Number(size) : size;
    touched = true;
  }

  const frequency = process.env.LOG_ROTATE_FREQUENCY?.trim().toLowerCase();
  if (frequency) {
    rotate.frequency = /^\d+$/.test(frequency) ? Number(frequency) : frequency;
    touched = true;
  }

  const count = process.env.LOG_ROTATE_COUNT?.trim();
  if (count) {
    rotate.count = Number(count);
    touched = true;
  }

  if (Object.keys(rotate).length > 0) logging.rotate = rotate;
  if (touched || Object.keys(logging).length > 0) rawConfig.logging = logging;
}

/**
 * Load and validate the hookrelay configuration.
 * Priority: CLI args → config file → defaults
 */
export function loadConfig(options: {
  configPath?: string;
  port?: number;
  host?: string;
  dbPath?: string;
} = {}): HookRelayConfig {
  let rawConfig: Record<string, unknown> = {};

  // Load from config file if found
  const configFile = findConfigFile(options.configPath);
  if (configFile) {
    const content = readFileSync(configFile, 'utf-8');
    const parsed = parseYaml(content);
    if (parsed && typeof parsed === 'object') {
      rawConfig = interpolateEnvVars(parsed) as Record<string, unknown>;
    }
    console.log(`[hookrelay] Loaded config from ${configFile}`);
  }

  // CLI overrides
  if (options.port) {
    rawConfig.server = { ...(rawConfig.server as object || {}), port: options.port };
  }
  if (options.host) {
    rawConfig.server = { ...(rawConfig.server as object || {}), host: options.host };
  }
  // Environment fallback for DATABASE_URL when not set in YAML
  const dbObj = (rawConfig.database as Record<string, unknown> | undefined) ?? {};
  if (!dbObj.url && process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0) {
    rawConfig.database = { ...dbObj, url: process.env.DATABASE_URL.trim() };
  }

  if (options.dbPath) {
    rawConfig.database = { ...(rawConfig.database as object || {}), url: options.dbPath };
  }

  applyLoggingEnv(rawConfig);

  // Environment fallback for REDIS_URL when not set in YAML
  const redisObj = (rawConfig.redis as Record<string, unknown> | undefined) ?? {};
  if (!redisObj.url && process.env.REDIS_URL && process.env.REDIS_URL.trim().length > 0) {
    rawConfig.redis = { ...redisObj, url: process.env.REDIS_URL.trim() };
  }

  // Validate
  const result = configSchema.safeParse(rawConfig);
  if (!result.success) {
    const errors = result.error.errors.map(e => `  - ${e.path.join('.')}: ${e.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${errors}`);
  }

  return result.data as HookRelayConfig;
}
