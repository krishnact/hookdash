import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../src/server.js';
import { closeDatabase } from '../src/db/connection.js';
import type { HookdashConfig } from '../src/types/index.js';

describe('Sources API (/api/sources)', () => {
  let tmpDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hookdash-sources-test-'));
    const config: HookdashConfig = {
      server: { port: 0, host: '127.0.0.1' },
      database: { path: join(tmpDir, 'test.db') },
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

  it('creates, lists, and fetches a source without exposing signing_secret', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sources',
      payload: {
        name: 'stripe-prod',
        provider: 'stripe',
        signing_secret: 'whsec_super_secret',
      },
    });

    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.name).toBe('stripe-prod');
    expect(created.provider).toBe('stripe');
    expect(created.has_signing_secret).toBe(true);
    expect(created.signing_secret).toBeUndefined();
    expect(created.active).toBe(1);
    expect(created.webhook_path).toBe('/webhook/stripe-prod');
    expect(created.endpoint_count).toBe(0);
    expect(created.event_count).toBe(0);

    const listRes = await app.inject({ method: 'GET', url: '/api/sources' });
    expect(listRes.statusCode).toBe(200);
    const list = listRes.json();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(created.id);
    expect(list[0].signing_secret).toBeUndefined();

    const getRes = await app.inject({ method: 'GET', url: `/api/sources/${created.id}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().id).toBe(created.id);

    const missingRes = await app.inject({ method: 'GET', url: '/api/sources/src_missing' });
    expect(missingRes.statusCode).toBe(404);
  });

  it('validates source names, providers, and duplicate names', async () => {
    const badName = await app.inject({
      method: 'POST',
      url: '/api/sources',
      payload: { name: 'Bad Name!', provider: 'generic' },
    });
    expect(badName.statusCode).toBe(400);

    const badProvider = await app.inject({
      method: 'POST',
      url: '/api/sources',
      payload: { name: 'custom-hook', provider: 'unknown' },
    });
    expect(badProvider.statusCode).toBe(400);

    const first = await app.inject({
      method: 'POST',
      url: '/api/sources',
      payload: { name: 'my-app', provider: 'generic' },
    });
    expect(first.statusCode).toBe(201);

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/sources',
      payload: { name: 'my-app', provider: 'github' },
    });
    expect(duplicate.statusCode).toBe(409);
  });

  it('updates fields while preserving secret unless explicitly cleared or replaced', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/sources',
        payload: {
          name: 'billing',
          provider: 'generic',
          signing_secret: 'initial-secret',
        },
      })
    ).json();

    // Update name/active without touching signing_secret
    const update1 = await app.inject({
      method: 'PUT',
      url: `/api/sources/${created.id}`,
      payload: { name: 'billing-v2', active: false },
    });
    expect(update1.statusCode).toBe(200);
    const after1 = update1.json();
    expect(after1.name).toBe('billing-v2');
    expect(after1.active).toBe(0);
    expect(after1.has_signing_secret).toBe(true);
    expect(after1.signing_secret).toBeUndefined();

    // Explicitly clear signing_secret
    const update2 = await app.inject({
      method: 'PUT',
      url: `/api/sources/${created.id}`,
      payload: { signing_secret: null },
    });
    expect(update2.statusCode).toBe(200);
    expect(update2.json().has_signing_secret).toBe(false);
  });

  it('immediately accepts signed webhooks on a UI-created source and protects deletion when events exist', async () => {
    const secret = 'test-signing-secret';
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/sources',
        payload: {
          name: 'live-source',
          provider: 'generic',
          signing_secret: secret,
        },
      })
    ).json();

    const body = JSON.stringify({ event: 'order.created', data: { id: 1 } });

    // Invalid signature rejected
    const badSigRes = await app.inject({
      method: 'POST',
      url: '/webhook/live-source',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': 'deadbeef',
      },
      payload: body,
    });
    expect(badSigRes.statusCode).toBe(401);

    // Valid signature accepted
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    const okRes = await app.inject({
      method: 'POST',
      url: '/webhook/live-source',
      headers: {
        'content-type': 'application/json',
        'x-webhook-signature': sig,
      },
      payload: body,
    });
    expect(okRes.statusCode).toBe(202);
    expect(okRes.json().event_type).toBe('order.created');

    // Deletion blocked while events reference the source
    const blockedDelete = await app.inject({
      method: 'DELETE',
      url: `/api/sources/${created.id}`,
    });
    expect(blockedDelete.statusCode).toBe(409);
  });

  it('deletes a source without events and detaches linked endpoints', async () => {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/sources',
        payload: { name: 'temp-source', provider: 'github' },
      })
    ).json();

    const ep = (
      await app.inject({
        method: 'POST',
        url: '/api/endpoints',
        payload: { url: 'http://localhost:3000/hook', source_id: created.id },
      })
    ).json();
    expect(ep.source_id).toBe(created.id);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/sources/${created.id}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ success: true, detached_endpoints: 1 });

    const endpoints = (await app.inject({ method: 'GET', url: '/api/endpoints' })).json();
    expect(endpoints[0].source_id).toBeNull();
  });
});
