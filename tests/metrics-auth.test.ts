import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthHook, type AuthConfig } from '../src/auth.js';
import { authorizeMetricsRequest } from '../src/metrics-auth.js';
import { setLiveRuntimeLimitsForTests } from '../src/runtime-limits.js';

describe('metrics API key auth', () => {
  const envAuth: AuthConfig = { username: 'admin', password: 'dashboard-secret' };
  let app: FastifyInstance;
  const originalKey = process.env.HOOKRELAY_METRICS_API_KEY;

  beforeEach(async () => {
    process.env.HOOKRELAY_METRICS_API_KEY = 'metrics-secret-key';
    setLiveRuntimeLimitsForTests({
      spool_pending_warn_threshold: 100_000,
      spool_rejected_warn_threshold: 100_000,
      spool_rejected_max_files: 200_000,
      spool_rejected_retention_days: 7,
      allow_webhook_loops: false,
      metrics_public: false,
      shutdown_pre_stop_ms: 0,
      shutdown_drain_timeout_ms: 30_000,
    });

    app = Fastify();
    app.addHook('onRequest', createAuthHook(envAuth));
    app.get('/metrics', async (request, reply) => {
      if (!(await authorizeMetricsRequest(request, reply))) return;
      return reply.type('text/plain').send('hookrelay_events_stored 1\n');
    });
    app.get('/api/events', async () => ({ ok: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    setLiveRuntimeLimitsForTests(null);
    if (originalKey === undefined) delete process.env.HOOKRELAY_METRICS_API_KEY;
    else process.env.HOOKRELAY_METRICS_API_KEY = originalKey;
  });

  it('rejects dashboard admin credentials on /metrics', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: {
        authorization: `Basic ${Buffer.from('admin:dashboard-secret').toString('base64')}`,
      },
    });
    expect(res.statusCode).toBe(401);
  });

  it('accepts the dedicated metrics API key as a Bearer token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer metrics-secret-key' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('hookrelay_events_stored 1');
  });

  it('accepts the dedicated metrics API key as X-API-Key', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { 'x-api-key': 'metrics-secret-key' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a missing or wrong metrics API key', async () => {
    const missing = await app.inject({ method: 'GET', url: '/metrics' });
    expect(missing.statusCode).toBe(401);

    const wrong = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('still requires dashboard auth for /api routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/events' });
    expect(res.statusCode).toBe(401);
  });
});
