import Fastify from 'fastify';
import fastifyRawBody from 'fastify-raw-body';
import { loadConfig } from './config/loader.js';
import { initDatabase, closeDatabase } from './db/connection.js';
import { initRedis, closeRedis } from './redis.js';
import { EndpointRateLimiter } from './delivery/rate-limiter.js';
import { normalizeHeaders } from './ingestion/parser.js';
import { incomingWebhookBody, rawQueryFromRequestUrl } from './delivery/query-params.js';
import { SegmentedWal } from './ingestion/wal.js';
import { SourceTokenCache } from './ingestion/token-cache.js';
import { initRuntimeLimits, getLiveRuntimeLimits } from './runtime-limits.js';
import { systemState } from './system-state.js';
import { buildFastifyLogger, DEFAULT_LOGGING } from './logging.js';

/**
 * Isolated webhook ingestion & segmented WAL service (`dist/ingest.js`).
 *
 * Intentionally contains NO dashboard, analytics, backups, cron scheduler,
 * transforms, or delivery worker — so heavy admin/UI queries can never stall
 * incoming `POST /webhook/:source` traffic.
 */
export async function runStandaloneIngest(options: {
  configPath?: string;
  dbUrl?: string;
  port?: number;
  host?: string;
  walDir?: string;
} = {}): Promise<void> {
  console.log('');
  console.log('  ∿  hookrelay ingest (isolated segmented WAL)');
  console.log('  ────────────────────────────────────────────');
  console.log('');

  const config = loadConfig({
    configPath: options.configPath,
    dbPath: options.dbUrl,
  });

  const port = options.port ?? Number.parseInt(process.env.INGEST_PORT || '9092', 10);
  const host = options.host ?? process.env.INGEST_HOST ?? '0.0.0.0';
  const walDir = options.walDir ?? process.env.WAL_DIR ?? './data/wal';
  const enableDrainer = process.env.WAL_ENABLE_DRAINER !== 'false';

  const db = await initDatabase(config);
  await initRedis(config.redis);
  await initRuntimeLimits(db).catch(() => {});

  const rateLimiter = new EndpointRateLimiter(config.redis);
  const tokenCache = new SourceTokenCache(db, walDir);
  await tokenCache.refresh();
  tokenCache.start();

  const wal = new SegmentedWal(walDir);
  wal.setRateLimiter(rateLimiter);
  if (enableDrainer) {
    wal.start();
  } else {
    console.log('[hookrelay-wal] Drainer disabled (WAL_ENABLE_DRAINER=false); append-only mode.');
  }

  const app = Fastify({
    logger: buildFastifyLogger(config.logging ?? DEFAULT_LOGGING),
    bodyLimit: 16 * 1024 * 1024,
  });

  await app.register(fastifyRawBody, {
    field: 'rawBody',
    global: true,
    encoding: false,
    runFirst: true,
  });

  app.get('/healthz', async (_req, reply) => {
    return reply.header('Cache-Control', 'no-store').status(200).send({
      status: 'alive',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/readyz', async (_req, reply) => {
    const authPolicy = tokenCache.getHealth();
    const walStatus = wal.getStatus();
    const ready = systemState.isReady() && !walStatus.recovery_halted && !authPolicy.stale && rateLimiter.getStatus().redis_connected;
    return reply.header('Cache-Control', 'no-store').status(ready ? 200 : 503).send({
      status: systemState.getState().mode,
      ready,
      auth_policy: authPolicy,
      wal: walStatus,
    });
  });

  app.get('/status', async (_req, reply) => {
    return reply.header('Cache-Control', 'no-store').send({
      status: systemState.getState().mode,
      auth_policy: tokenCache.getHealth(),
      wal: wal.getStatus(),
      rate_limiter: rateLimiter.getStatus(),
    });
  });

  const handleWebhook = async (
    request: any,
    reply: any,
    workspaceSlug: string,
    sourceName: string,
  ) => {
    if (!systemState.isReady()) {
      const sys = systemState.getState();
      return reply
        .header('Retry-After', '5')
        .header('Cache-Control', 'no-store')
        .status(503)
        .send({
          error:
            sys.mode === 'shutting_down'
              ? 'Ingest node is shutting down; please retry on another node.'
              : 'Ingest node is draining; please retry on another node.',
          status: sys.mode,
        });
    }

    const normalizedWs = (workspaceSlug || 'default').trim().toLowerCase();
    const headers = normalizeHeaders(
      request.headers as Record<string, string | string[] | undefined>,
    );

    if (
      !getLiveRuntimeLimits().allow_webhook_loops &&
      (headers['x-hookrelay-delivery-id'] || headers['x-hookrelay-batch'] === 'true')
    ) {
      return reply.status(409).send({
        error:
          'Webhook forwarding loop detected: request carries outgoing HookRelay delivery headers.',
      });
    }

    const rawBody = incomingWebhookBody(
      request.method,
      (request as typeof request & { rawBody?: Buffer }).rawBody,
    );
    if (!rawBody) {
      return reply.status(400).send({ error: 'Missing raw body.' });
    }
    if (request.method === 'GET') {
      headers['x-hookrelay-http-method'] = 'GET';
    }
    const query = rawQueryFromRequestUrl(request.url);

    // Verified against in-memory/on-disk SHA-256 snapshot (works even during PG outages up to maxAgeMs)
    const tokenCheck = tokenCache.verify(sourceName, headers, normalizedWs);
    if (!tokenCheck.allowed) {
      if (tokenCheck.httpStatus === 503) {
        return reply
          .header('Retry-After', '5')
          .header('Cache-Control', 'no-store')
          .status(503)
          .send({ error: tokenCheck.reason || 'Authorization policy unavailable; please retry.' });
      }
      return reply
        .header('WWW-Authenticate', 'Bearer realm="hookrelay-webhook"')
        .status(401)
        .send({ error: tokenCheck.reason || 'Unauthorized' });
    }

    try {
      const appended = await wal.appendAndVerify({
        workspaceSlug: normalizedWs,
        sourceName,
        headers,
        rawBody,
        query,
        authTokenValid: tokenCheck.policy === 'protected' && tokenCheck.allowed,
      });
      return reply.status(202).send({
        event_id: appended.eventId,
        workspace: normalizedWs,
        source: sourceName,
        wal_segment: appended.segment,
        wal_offset: appended.offset,
        sha256: appended.sha256,
        received_at: appended.receivedAt,
      });
    } catch (err) {
      app.log.error(err, `WAL append failed for "${normalizedWs}/${sourceName}"`);
      return reply
        .header('Retry-After', '5')
        .header('Cache-Control', 'no-store')
        .status(503)
        .send({
          error: 'Failed to durably persist incoming webhook to WAL; please retry.',
        });
    }
  };

  app.post<{ Params: { source: string } }>(
    '/webhook/pool/:source',
    async (request, reply) => handleWebhook(request, reply, 'ws_site_admin', request.params.source),
  );

  app.get<{ Params: { source: string } }>(
    '/webhook/pool/:source',
    async (request, reply) => handleWebhook(request, reply, 'ws_site_admin', request.params.source),
  );

  app.post<{ Params: { organization: string; workspace: string; source: string } }>(
    '/webhook/:organization/:workspace/:source',
    async (request, reply) => {
      const orgSlug = request.params.organization.trim().toLowerCase();
      const wsSlug = request.params.workspace.trim().toLowerCase();
      const wsRes = await db.query<{ id: string }>(
        `SELECT w.id
         FROM workspaces w
         JOIN organizations o ON o.id = w.organization_id
         WHERE LOWER(o.slug) = $1 AND LOWER(w.slug) = $2
         LIMIT 1`,
        [orgSlug, wsSlug],
      );
      if (!wsRes.rows[0]) {
        return reply.status(404).send({ error: `Workspace "${orgSlug}/${wsSlug}" not found.` });
      }
      return handleWebhook(request, reply, wsRes.rows[0].id, request.params.source);
    },
  );

  app.get<{ Params: { organization: string; workspace: string; source: string } }>(
    '/webhook/:organization/:workspace/:source',
    async (request, reply) => {
      const orgSlug = request.params.organization.trim().toLowerCase();
      const wsSlug = request.params.workspace.trim().toLowerCase();
      const wsRes = await db.query<{ id: string }>(
        `SELECT w.id
         FROM workspaces w
         JOIN organizations o ON o.id = w.organization_id
         WHERE LOWER(o.slug) = $1 AND LOWER(w.slug) = $2
         LIMIT 1`,
        [orgSlug, wsSlug],
      );
      if (!wsRes.rows[0]) {
        return reply.status(404).send({ error: `Workspace "${orgSlug}/${wsSlug}" not found.` });
      }
      return handleWebhook(request, reply, wsRes.rows[0].id, request.params.source);
    },
  );

  app.post<{ Params: { workspace: string; source: string } }>(
    '/webhook/:workspace/:source',
    async (request, reply) => handleWebhook(request, reply, request.params.workspace, request.params.source),
  );

  app.get<{ Params: { workspace: string; source: string } }>(
    '/webhook/:workspace/:source',
    async (request, reply) => handleWebhook(request, reply, request.params.workspace, request.params.source),
  );

  app.post<{ Params: { source: string } }>(
    '/webhook/:source',
    async (request, reply) => handleWebhook(request, reply, 'default', request.params.source),
  );

  app.get<{ Params: { source: string } }>(
    '/webhook/:source',
    async (request, reply) => handleWebhook(request, reply, 'default', request.params.source),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    await initRuntimeLimits(db).catch(() => {});
    const live = getLiveRuntimeLimits();
    const preStopMs = live.shutdown_pre_stop_ms;
    const drainTimeoutMs = live.shutdown_drain_timeout_ms;
    const deadline = Date.now() + preStopMs + drainTimeoutMs;

    console.log(`\n[hookrelay-ingest] ${signal} received, draining gracefully (timeout: ${drainTimeoutMs}ms)...`);
    systemState.markShuttingDown(`${signal} received`);

    if (preStopMs > 0) {
      await new Promise<void>((r) => setTimeout(r, preStopMs));
    }

    await app.close();
    tokenCache.stop();
    wal.flushPendingWrites();

    if (enableDrainer) {
      while (wal.getStatus().pending_bytes > 0 && Date.now() < deadline) {
        const res = await wal.drainOnce(1000);
        if (res.pending_bytes === 0) break;
        if (res.drained === 0 && res.rejected === 0) {
          await new Promise<void>((r) => setTimeout(r, Math.min(500, Math.max(0, deadline - Date.now()))));
        }
      }
    }

    wal.close();
    await rateLimiter.close();
    await closeRedis();
    await closeDatabase();
    console.log('[hookrelay-ingest] Shutdown complete.');
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  await app.listen({ port, host });
  console.log(`  🪝 Isolated ingest listening on http://${host}:${port}/webhook/:source`);
  console.log(`  🩺 Health probes: http://${host}:${port}/healthz · /readyz · /status`);
  console.log('');
}

if (process.argv[1] && process.argv[1].endsWith('ingest.js')) {
  void runStandaloneIngest().catch((err) => {
    console.error('[hookrelay-ingest] Fatal error:', err.message);
    process.exit(1);
  });
}
