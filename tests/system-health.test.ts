import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { systemState } from '../src/system-state.js';
import { isPublicRoute } from '../src/auth.js';
import { evaluateReadiness, systemRoutes } from '../src/api/system.js';
import ingestionRoutes from '../src/ingestion/routes.js';

describe('systemState & health/drain endpoints', () => {
  let app: FastifyInstance;
  let dbHealthy: boolean;

  beforeEach(async () => {
    systemState.reset();
    dbHealthy = true;

    app = Fastify();
    app.decorate('db', {
      query: async (sql: string) => {
        if (!dbHealthy) throw new Error('connection refused');
        if (sql.includes('COUNT(*)')) return { rows: [{ total_queued: 3, due_now: 1 }] };
        return { rows: [{ '?column?': 1 }] };
      },
    } as any);
    app.decorate('rateLimiter', {
      getStatus: () => ({
        backend: 'memory',
        redis_configured: false,
        redis_connected: false,
        key_prefix: 'hookrelay:rl',
      }),
    } as any);
    app.decorate('webhookSpool', {
      getStatus: () => ({
        spool_dir: './data/spool',
        pending_files: 0,
        rejected_files: 0,
        oldest_pending_age_ms: null,
        draining: false,
        written_total: 0,
        drained_total: 0,
        rejected_total: 0,
        last_drain_at: null,
        last_drain_error: null,
      }),
      writeAndVerify: () => ({
        eventId: 'evt_test',
        filePath: '/tmp/test.spool',
        sha256: 'abc',
        receivedAt: new Date().toISOString(),
      }),
    } as any);
    app.decorate('getInFlightCount', () => 0);

    app.get('/healthz', async (_req, reply) => {
      return reply.status(200).send({ status: 'alive' });
    });
    app.get('/readyz', async (_req, reply) => {
      const result = await evaluateReadiness(app);
      return reply.header('Cache-Control', 'no-store').status(result.httpStatus).send(result.body);
    });
    app.get('/api/health', async (_req, reply) => {
      const result = await evaluateReadiness(app);
      return reply.header('Cache-Control', 'no-store').status(result.httpStatus).send(result.body);
    });

    await app.register(systemRoutes, { prefix: '/api/system' });
    await app.register(ingestionRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    systemState.reset();
  });

  it('keeps /healthz, /readyz, and /api/health public while keeping /api/system/* protected', () => {
    expect(isPublicRoute('GET', '/healthz')).toBe(true);
    expect(isPublicRoute('HEAD', '/healthz')).toBe(true);
    expect(isPublicRoute('GET', '/readyz')).toBe(true);
    expect(isPublicRoute('HEAD', '/readyz')).toBe(true);
    expect(isPublicRoute('GET', '/api/health')).toBe(true);
    expect(isPublicRoute('POST', '/webhook/:source')).toBe(true);

    expect(isPublicRoute('GET', '/api/system/status')).toBe(false);
    expect(isPublicRoute('POST', '/api/system/drain')).toBe(false);
    expect(isPublicRoute('POST', '/api/system/resume')).toBe(false);
  });

  it('returns 200 on /readyz and /api/health when up and PostgreSQL is healthy', async () => {
    const readyz = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyz.statusCode).toBe(200);
    expect(readyz.json().ready).toBe(true);
    expect(readyz.json().status).toBe('ok');

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().checks.postgres.ok).toBe(true);
  });

  it('returns 503 on /readyz and /api/health when PostgreSQL is unreachable while /healthz stays 200', async () => {
    dbHealthy = false;

    const liveness = await app.inject({ method: 'GET', url: '/healthz' });
    expect(liveness.statusCode).toBe(200);

    const readyz = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyz.statusCode).toBe(503);
    expect(readyz.json().ready).toBe(false);
    expect(readyz.json().status).toBe('unhealthy');
  });

  it('toggles drain and resume via API and rejects new webhooks with 503 Retry-After while draining', async () => {
    const drainRes = await app.inject({
      method: 'POST',
      url: '/api/system/drain',
      payload: { reason: 'rolling deploy' },
    });
    expect(drainRes.statusCode).toBe(200);
    expect(drainRes.json().status).toBe('draining');
    expect(drainRes.json().system.reason).toBe('rolling deploy');
    expect(drainRes.json().queue.total_queued).toBe(3);

    const liveness = await app.inject({ method: 'GET', url: '/healthz' });
    expect(liveness.statusCode).toBe(200);

    const readyzDown = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyzDown.statusCode).toBe(503);
    expect(readyzDown.json().status).toBe('draining');

    const hookDown = await app.inject({
      method: 'POST',
      url: '/webhook/stripe',
      payload: { id: 'evt_1' },
    });
    expect(hookDown.statusCode).toBe(503);
    expect(hookDown.headers['retry-after']).toBe('5');

    const resumeRes = await app.inject({ method: 'POST', url: '/api/system/resume' });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().ready).toBe(true);

    const readyzUp = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyzUp.statusCode).toBe(200);
  });

  it('does not allow resuming or changing drain state once shutting_down', async () => {
    systemState.markShuttingDown('SIGTERM');
    expect(systemState.isReady()).toBe(false);

    const readyz = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyz.statusCode).toBe(503);
    expect(readyz.json().status).toBe('shutting_down');

    const resumeRes = await app.inject({ method: 'POST', url: '/api/system/resume' });
    expect(resumeRes.statusCode).toBe(409);

    const drainRes = await app.inject({ method: 'POST', url: '/api/system/drain' });
    expect(drainRes.statusCode).toBe(409);
  });

  it('blocks webhook forwarding loops carrying outgoing HookRelay delivery headers with 409', async () => {
    const singleLoop = await app.inject({
      method: 'POST',
      url: '/webhook/test',
      headers: { 'x-hookrelay-delivery-id': 'dlv_123' },
      payload: { ok: true },
    });
    expect(singleLoop.statusCode).toBe(409);
    expect(singleLoop.json().error).toContain('loop');

    const batchLoop = await app.inject({
      method: 'POST',
      url: '/webhook/test',
      headers: { 'x-hookrelay-batch': 'true' },
      payload: { batch: true },
    });
    expect(batchLoop.statusCode).toBe(409);
  });
});
