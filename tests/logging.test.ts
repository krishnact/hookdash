import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config/schema.js';
import { loadConfig } from '../src/config/loader.js';
import { buildFastifyLogger } from '../src/logging.js';

const LOG_ENV_KEYS = [
  'LOG_LEVEL',
  'LOG_FORMAT',
  'LOG_FILE',
  'LOG_ROTATE_SIZE',
  'LOG_ROTATE_FREQUENCY',
  'LOG_ROTATE_COUNT',
] as const;

const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of LOG_ENV_KEYS) {
    const previous = savedEnv.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  savedEnv.clear();
});

function setLogEnv(values: Partial<Record<(typeof LOG_ENV_KEYS)[number], string>>): void {
  for (const key of LOG_ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  }
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
  }
}

describe('rotating log configuration', () => {
  it('defaults to one line per event on stdout', () => {
    const logging = configSchema.parse({}).logging;
    expect(logging.format).toBe('pretty');
    expect(logging.rotate).toEqual({ size: '10m', frequency: 'daily', count: 7 });

    const logger = buildFastifyLogger(logging);
    expect(logger.level).toBe('info');
    expect(logger.transport?.target).toBe('pino-pretty');
    expect(logger.transport?.options).toMatchObject({ singleLine: true });
    expect(logger.transport?.targets).toBeUndefined();
  });

  it('builds JSON logs on stdout and a rotating JSON file', () => {
    const logging = configSchema.parse({
      logging: {
        level: 'info',
        format: 'json',
        file: '/var/log/hookrelay/hookrelay.log',
        rotate: { size: '20m', frequency: 'daily', count: 14 },
      },
    }).logging;

    const targets = buildFastifyLogger(logging).transport?.targets ?? [];
    expect(targets.map((target) => target.target)).toEqual(['pino/file', 'pino-roll']);
    expect(targets[1]?.options).toMatchObject({
      file: '/var/log/hookrelay/hookrelay.log',
      frequency: 'daily',
      size: '20m',
      mkdir: true,
      limit: { count: 14 },
    });
  });

  it('builds one-line stdout logs while the rotating file stays JSON', () => {
    const logging = configSchema.parse({
      logging: {
        format: 'pretty',
        file: './logs/hookrelay.log',
        rotate: { size: '10m', frequency: 'hourly', count: 7 },
      },
    }).logging;

    const targets = buildFastifyLogger(logging).transport?.targets ?? [];
    expect(targets[0]?.target).toBe('pino-pretty');
    expect(targets[0]?.options).toMatchObject({ singleLine: true });
    expect(targets[1]?.target).toBe('pino-roll');
    expect(targets[1]?.options).toMatchObject({ frequency: 'hourly', size: '10m' });
  });

  it('accepts LOG_FORMAT=one-line and file rotation overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hookrelay-log-'));
    const configPath = join(dir, 'hookrelay.config.yml');
    writeFileSync(configPath, 'logging:\n  format: json\n  level: debug\n');
    setLogEnv({
      LOG_FORMAT: 'one-line',
      LOG_FILE: join(dir, 'hookrelay.log'),
      LOG_ROTATE_SIZE: '5m',
      LOG_ROTATE_COUNT: '3',
    });

    try {
      const logging = loadConfig({ configPath }).logging;
      expect(logging?.format).toBe('pretty');
      expect(logging?.level).toBe('debug');
      expect(logging?.file).toBe(join(dir, 'hookrelay.log'));
      expect(logging?.rotate.size).toBe('5m');
      expect(logging?.rotate.count).toBe(3);
      expect(logging?.rotate.frequency).toBe('daily');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
