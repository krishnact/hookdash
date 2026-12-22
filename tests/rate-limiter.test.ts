import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../src/server.js';
import { closeDatabase } from '../src/db/connection.js';
import { EndpointRateLimiter } from '../src/delivery/rate-limiter.js';
import type { HookRelayConfig } from '../src/types/index.js';

describe.skipIf(!process.env.DATABASE_URL)('Endpoint Rate Limiting', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const config: HookRelayConfig = {
      server: { port: 0, host: '127.0.0.1' },
      database: { url: process.env.DATABASE_URL!, pool_size: 5 },
      delivery: {
        poll_interval: 1000,
        concurrency: 10,
        default_timeout: 5000,
        default_max_retries: 3,
        retry_base_delay_ms: 1000,
        retry_max_delay_ms: 3600000,
        retry_jitter_factor: 0.25,
        retry_backoff_multiplier: 2,
        circuit_failure_threshold: 5,
        circuit_cooldown_ms: 60000,
      },
      redis: { url: process.env.REDIS_URL || 'redis://localhost:6379', key_prefix: 'hookrelay:rl:test' },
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
    await closeDatabase();
  });

  it('enforces count per window and isolates endpoints and updated policies', async () => {
    const limiter = new EndpointRateLimiter({ key_prefix: 'test:rl' });
    try {
      // Unlimited when null
      expect((await limiter.consume('ep_unlimited', null, null)).allowed).toBe(true);

      // Allow 5 per 60s on ep_a
      for (let i = 0; i < 5; i++) {
        const res = await limiter.consume('ep_a', 5, 60);
        expect(res.allowed).toBe(true);
      }

      // 6th is denied with positive retryAfterMs
      const blocked = await limiter.consume('ep_a', 5, 60);
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfterMs).toBeGreaterThan(0);

      // Separate endpoint ep_b is unaffected
      expect((await limiter.consume('ep_b', 5, 60)).allowed).toBe(true);

      // Changing policy on ep_a takes effect immediately
      expect((await limiter.consume('ep_a', 10, 60)).allowed).toBe(true);
    } finally {
      await limiter.close();
    }
  });

  it('validates, persists, preserves on toggle, and clears rate limits via /api/endpoints', async () => {
    // Reject partial rate limit
    const partialRes = await app.inject({
      method: 'POST',
      url: '/api/endpoints',
      payload: { url: 'http://localhost:3000/hook', rate_limit_count: 5 },
    });
    expect(partialRes.statusCode).toBe(400);

    // Create with 5 per 60s
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/endpoints',
      payload: {
        url: 'http://localhost:3000/hook',
        rate_limit_count: 5,
        rate_limit_window_sec: 60,
      },
    });
    expect(createRes.statusCode).toBe(200);
    const ep = createRes.json();
    expect(ep.rate_limit_count).toBe(5);
    expect(ep.rate_limit_window_sec).toBe(60);

    // Toggling active preserves rate limit and other omitted fields
    const toggleRes = await app.inject({
      method: 'PUT',
      url: `/api/endpoints/${ep.id}`,
      payload: { active: false },
    });
    expect(toggleRes.statusCode).toBe(200);
    expect(toggleRes.json().active).toBe(0);
    expect(toggleRes.json().rate_limit_count).toBe(5);
    expect(toggleRes.json().rate_limit_window_sec).toBe(60);

    // Clear rate limit
    const clearRes = await app.inject({
      method: 'PUT',
      url: `/api/endpoints/${ep.id}`,
      payload: { rate_limit_count: null, rate_limit_window_sec: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json().rate_limit_count).toBeNull();
    expect(clearRes.json().rate_limit_window_sec).toBeNull();

    // Health reports rate_limiter status
    const health = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(health.rate_limiter.backend).toBe('redis');
    expect(health.rate_limiter.redis_configured).toBe(true);
    expect(health.rate_limiter.redis_connected).toBe(true);
  });
});
