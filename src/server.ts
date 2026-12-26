import Fastify from 'fastify';
import fastifyCors from '@fastify/cors';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyRawBody from 'fastify-raw-body';
import { resolve, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import type { HookRelayConfig } from './types/index.js';
import { initDatabase, resolveDatabaseUrl, seedFromConfig } from './db/connection.js';
import { closeRedis, initRedis } from './redis.js';
import { RetentionCleaner } from './db/retention.js';
import { CronScheduler } from './cron/scheduler.js';
import { WebhookSpool } from './ingestion/spool.js';
import { loadAuthConfig, createAuthHook } from './auth.js';
import { EndpointRateLimiter } from './delivery/rate-limiter.js';
import { renderPrometheusMetrics } from './metrics.js';
import { authorizeMetricsRequest } from './metrics-auth.js';
import { inspectWalDirectory } from './ingestion/wal.js';
import { startSsePgListener, stopSsePgListener } from './api/sse.js';
import { evaluateReadiness } from './api/system.js';
import {
  initRuntimeLimits,
  runtimeLimitsEvents,
  type RuntimeLimitsConfig,
} from './runtime-limits.js';
import { initKafkaReplySettings } from './delivery/kafka-reply-settings.js';
import { initTransformSandboxConfig } from './delivery/transform-runner.js';
import { buildFastifyLogger, DEFAULT_LOGGING } from './logging.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export async function createServer(config: HookRelayConfig) {
  const app = Fastify({
    logger: buildFastifyLogger(config.logging ?? DEFAULT_LOGGING),
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(fastifyCors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  await app.register(fastifyCookie);

  await app.register(fastifyRawBody, {
    field: 'rawBody',
    global: true,
    encoding: false,
    runFirst: true,
  });

  // ─── PostgreSQL ───────────────────────────────────────
  const db = await initDatabase(config);
  await initRedis(config.redis);
  await seedFromConfig(config);

  const rateLimiter = new EndpointRateLimiter(config.redis);
  const retentionCleaner = new RetentionCleaner(db, config);
  const cronScheduler = new CronScheduler(db, app);
  const initialLimits = await initRuntimeLimits(db);
  await initKafkaReplySettings(db);
  await initTransformSandboxConfig(db);
  const webhookSpool = new WebhookSpool();
  webhookSpool.applyRuntimeLimits({
    pendingWarnThreshold: initialLimits.spool_pending_warn_threshold,
    rejectedWarnThreshold: initialLimits.spool_rejected_warn_threshold,
    rejectedMaxFiles: initialLimits.spool_rejected_max_files,
    rejectedRetentionDays: initialLimits.spool_rejected_retention_days,
  });
  const onLimitsUpdated = (next: RuntimeLimitsConfig) => {
    webhookSpool.applyRuntimeLimits({
      pendingWarnThreshold: next.spool_pending_warn_threshold,
      rejectedWarnThreshold: next.spool_rejected_warn_threshold,
      rejectedMaxFiles: next.spool_rejected_max_files,
      rejectedRetentionDays: next.spool_rejected_retention_days,
    });
  };
  runtimeLimitsEvents.on('limits:updated', onLimitsUpdated);
  webhookSpool.setRateLimiter(rateLimiter);
  webhookSpool.start();

  app.decorate('hookrelayConfig', config);
  app.decorate('db', db);
  app.decorate('rateLimiter', rateLimiter);
  app.decorate('retentionCleaner', retentionCleaner);
  app.decorate('cronScheduler', cronScheduler);
  app.decorate('webhookSpool', webhookSpool);
  app.decorate('getInFlightCount', () => 0);
  app.decorate('getWorkerDiagnostics', () => ({
    running: false,
    started_at: null,
    poll_interval_ms: config.delivery.poll_interval,
    concurrency: config.delivery.concurrency,
    in_flight_count: 0,
    available_slots: config.delivery.concurrency,
    last_tick_at: null,
    last_dispatch_at: null,
    last_dispatch_count: 0,
    last_completed_at: null,
    last_error: null,
    last_error_at: null,
    total_dispatched: 0,
    total_completed: 0,
    total_errors: 0,
    in_flight: [] as any[],
    waiting_batches: [] as any[],
  }));
  app.decorate('forceWakeWorker', async () => ({ dispatched: 0, in_flight_count: 0 }));

  app.addHook('onClose', async () => {
    runtimeLimitsEvents.off('limits:updated', onLimitsUpdated);
    webhookSpool.stop();
    cronScheduler.stop();
    retentionCleaner.stop();
    await stopSsePgListener();
    await rateLimiter.close();
    await closeRedis();
  });

  await startSsePgListener(resolveDatabaseUrl(config));

  // ─── Web UI Authentication & RBAC ─────────────────────
  const authConfig = loadAuthConfig();
  app.addHook('onRequest', createAuthHook(authConfig, db));
  if (authConfig) {
    console.log(`[hookrelay] Env super-admin configured (user: ${authConfig.username})`);
  } else {
    console.log('[hookrelay] HOOKRELAY_USERNAME/PASSWORD not set (auth activates automatically when DB users exist)');
  }

  // ─── Health & Readiness Probes (Caddy / K8s) ──────────
  app.get('/healthz', async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').status(200).send({
      status: 'alive',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/readyz', async (_request, reply) => {
    const result = await evaluateReadiness(app);
    return reply.header('Cache-Control', 'no-store').status(result.httpStatus).send(result.body);
  });

  // ─── Prometheus Metrics ───────────────────────────────
  app.get('/metrics', async (request, reply) => {
    if (!(await authorizeMetricsRequest(request, reply))) {
      return;
    }
    const status = await retentionCleaner.getStatus();
    const spoolStatus = webhookSpool.getStatus();
    const body = await renderPrometheusMetrics({
      db,
      inFlightCount: app.getInFlightCount(),
      dbSizeBytes: status.db_size_bytes,
      redisConnected: rateLimiter.getStatus().redis_connected,
      spool: {
        pendingFiles: spoolStatus.pending_files,
        rejectedFiles: spoolStatus.rejected_files,
        recycleBinFiles: spoolStatus.recycle_bin_files,
        movedToRecycleBinTotal: spoolStatus.moved_to_recycle_bin_total,
        warning: spoolStatus.warning,
        countsApproximate: spoolStatus.counts_approximate,
        oldestPendingAgeMs: spoolStatus.oldest_pending_age_ms,
        draining: spoolStatus.draining,
        writtenTotal: spoolStatus.written_total,
        drainedTotal: spoolStatus.drained_total,
        rejectedTotal: spoolStatus.rejected_total,
      },
      wal: inspectWalDirectory(),
    });
    return reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').send(body);
  });

  // ─── API & Ingestion Routes ───────────────────────────
  const ingestionRoutes = (await import('./ingestion/routes.js')).default;
  await app.register(ingestionRoutes);

  const { apiRoutes } = await import('./api/routes.js');
  await app.register(apiRoutes, { prefix: '/api' });

  // ─── Dashboard Static Files ───────────────────────────
  const dashboardPaths = [
    resolve(__dirname, '../dashboard/dist'),
    resolve(__dirname, '../../dashboard/dist'),
    resolve(dirname(__dirname), 'dashboard/dist'),
  ];

  let dashboardPath: string | null = null;
  for (const p of dashboardPaths) {
    if (existsSync(p)) {
      dashboardPath = p;
      break;
    }
  }

  if (dashboardPath) {
    await app.register(fastifyStatic, {
      root: dashboardPath,
      prefix: '/',
      wildcard: true,
    });

    app.setNotFoundHandler((request, reply) => {
      if (
        request.url.startsWith('/api/') ||
        request.url.startsWith('/webhook/') ||
        request.url === '/healthz' ||
        request.url === '/readyz'
      ) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });

    console.log(`[hookrelay] Dashboard serving from ${dashboardPath}`);
  } else {
    console.log('[hookrelay] Dashboard not found (run `npm run build:dashboard` to enable)');
    app.get('/', async (_request, reply) => {
      return reply.type('text/html').send(`
        <!DOCTYPE html>
        <html>
          <head><title>hookrelay</title></head>
          <body style="font-family:system-ui;background:#0a0a0f;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
            <div style="text-align:center">
              <h1>∿ hookrelay</h1>
              <p style="color:#888">Dashboard not built. Run <code style="background:#1e1e2e;padding:2px 8px;border-radius:4px">npm run build:dashboard</code></p>
              <p style="color:#888;margin-top:20px">API available at <a href="/api/health" style="color:#3b82f6">/api/health</a></p>
            </div>
          </body>
        </html>
      `);
    });
  }

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    hookrelayConfig: HookRelayConfig;
    db: Pool;
    rateLimiter: EndpointRateLimiter;
    retentionCleaner: RetentionCleaner;
    cronScheduler: CronScheduler;
    webhookSpool: WebhookSpool;
    getInFlightCount: () => number;
    getWorkerDiagnostics: () => Record<string, any>;
    forceWakeWorker: () => Promise<{ dispatched: number; in_flight_count: number }>;
  }
}
