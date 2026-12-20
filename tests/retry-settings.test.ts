import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../src/server.js';
import { closeDatabase } from '../src/db/connection.js';
import { getNextRetryDelay } from '../src/delivery/retry.js';
import type { HookdashConfig } from '../src/types/index.js';

describe('Retry Strategy & Settings API (/api/settings/retry)', () => {
  let tmpDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hookdash-retry-test-'));
    const config: HookdashConfig = {
      server: { port: 0, host: '127.0.0.1' },
      database: { path: join(tmpDir, 'test.db') },
      delivery: {
        poll_interval: 1000,
        concurrency: 10,
        default_timeout: 30000,
        default_max_retries: 8,
        retry_base_delay_ms: 1000,
        retry_max_delay_ms: 3600000,
        retry_jitter_factor: 0.25,
        retry_backoff_multiplier: 2,
        circuit_failure_threshold: 5,
        circuit_cooldown_ms: 60000,
      },
      redis: { key_prefix: 'hookdash:rl:test' },
      retention: {
        enabled: true,
        retention_days: 30,
        keep_dead_letter: true,
        cleanup_interval_minutes: 60,
        batch_size: 500,
      },
      sources: [],
    };
    app = await createServer(config);
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
    closeDatabase();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('computes retry delay with custom options', () => {
    const delayZeroJitter = getNextRetryDelay(2, {
      baseDelayMs: 500,
      maxDelayMs: 10000,
      jitterFactor: 0,
      backoffMultiplier: 3,
    });
    expect(delayZeroJitter).toBe(500 * Math.pow(3, 2)); // 4500ms

    const capped = getNextRetryDelay(10, {
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      jitterFactor: 0,
      backoffMultiplier: 2,
    });
    expect(capped).toBe(5000);
  });

  it('returns defaults, saves partial overrides, validates bounds, and resets to defaults', async () => {
    const initial = (await app.inject({ method: 'GET', url: '/api/settings/retry' })).json();
    expect(initial.is_customized).toBe(false);
    expect(initial.settings.retry_base_delay_ms).toBe(1000);

    // Partial update
    const updRes = await app.inject({
      method: 'PUT',
      url: '/api/settings/retry',
      payload: {
        retry_base_delay_ms: 2000,
        retry_max_delay_ms: 120000,
        retry_backoff_multiplier: 3,
        retry_jitter_factor: 0.1,
        circuit_failure_threshold: 3,
      },
    });
    expect(updRes.statusCode).toBe(200);
    const updated = updRes.json();
    expect(updated.is_customized).toBe(true);
    expect(updated.settings.retry_base_delay_ms).toBe(2000);
    expect(updated.settings.retry_max_delay_ms).toBe(120000);
    expect(updated.settings.retry_backoff_multiplier).toBe(3);
    expect(updated.settings.retry_jitter_factor).toBe(0.1);
    expect(updated.settings.circuit_failure_threshold).toBe(3);
    // Unchanged field preserved
    expect(updated.settings.default_max_retries).toBe(8);

    // Reject max < base
    const invalidRange = await app.inject({
      method: 'PUT',
      url: '/api/settings/retry',
      payload: { retry_base_delay_ms: 5000, retry_max_delay_ms: 1000 },
    });
    expect(invalidRange.statusCode).toBe(400);

    // Reset
    const resetRes = await app.inject({ method: 'DELETE', url: '/api/settings/retry' });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().is_customized).toBe(false);
    expect(resetRes.json().settings.retry_base_delay_ms).toBe(1000);
  });
});
