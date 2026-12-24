import http from 'node:http';
import { loadConfig } from './config/loader.js';
import { initDatabase, closeDatabase } from './db/connection.js';
import { initRedis, closeRedis } from './redis.js';
import { DeliveryWorker } from './delivery/worker.js';
import { EndpointRateLimiter } from './delivery/rate-limiter.js';
import { initRuntimeLimits, getLiveRuntimeLimits } from './runtime-limits.js';
import { initKafkaReplySettings } from './delivery/kafka-reply-settings.js';

export async function runStandaloneWorker(options: {
  configPath?: string;
  dbUrl?: string;
  workerId?: string;
  healthPort?: number;
} = {}): Promise<void> {
  console.log('');
  console.log('  ∿  hookrelay worker (scalable delivery pod)');
  console.log('  ──────────────────────────────────────────');
  console.log('');

  const config = loadConfig({
    configPath: options.configPath,
    dbPath: options.dbUrl,
  });

  const db = await initDatabase(config);
  await initRedis(config.redis);
  await initRuntimeLimits(db);
  await initKafkaReplySettings(db);
  const rateLimiter = new EndpointRateLimiter(config.redis);
  const worker = new DeliveryWorker(config, rateLimiter, options.workerId);
  await worker.start();

  let isDraining = false;

  // Optional lightweight HTTP liveness/readiness probe for Docker / Kubernetes / Caddy
  let probeServer: http.Server | null = null;
  const healthPort =
    options.healthPort ??
    (process.env.WORKER_HEALTH_PORT ? parseInt(process.env.WORKER_HEALTH_PORT, 10) : 0);

  if (healthPort && !Number.isNaN(healthPort) && healthPort > 0) {
    probeServer = http.createServer((req, res) => {
      if (req.url === '/health' || req.url === '/healthz') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        res.end(
          JSON.stringify({
            status: isDraining ? 'draining' : 'ok',
            worker: worker.getDiagnostics(),
            rate_limiter: rateLimiter.getStatus(),
          }),
        );
        return;
      }
      if (req.url === '/ready' || req.url === '/readyz') {
        const redisOk = rateLimiter.getStatus().redis_connected;
        const ready = !isDraining && redisOk;
        res.writeHead(ready ? 200 : 503, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        res.end(
          JSON.stringify({
            status: isDraining ? 'draining' : ready ? 'ok' : 'unhealthy',
            ready,
            worker: worker.getDiagnostics(),
            rate_limiter: rateLimiter.getStatus(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    probeServer.listen(healthPort, '0.0.0.0', () => {
      console.log(`  🩺 Worker health probe: http://0.0.0.0:${healthPort}/health (readiness: /ready)`);
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      console.log(`[hookrelay-worker] ${signal} received again, shutdown already in progress...`);
      return;
    }
    shuttingDown = true;
    isDraining = true;

    // Refresh persisted runtime limits right before shutting down so UI changes apply immediately
    await initRuntimeLimits(db).catch(() => {});
    const liveLimits = getLiveRuntimeLimits();
    const preStopMs = liveLimits.shutdown_pre_stop_ms;
    const drainTimeoutMs = liveLimits.shutdown_drain_timeout_ms;

    console.log(`\n[hookrelay-worker] ${signal} received, draining in-flight deliveries (timeout: ${drainTimeoutMs}ms)...`);

    if (preStopMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, preStopMs));
    }

    // Stop claiming new rows so sibling pods handle new traffic while we finish in-flight work
    await worker.stopScheduling();
    const drainRes = await worker.drainWithTimeout(drainTimeoutMs);
    if (drainRes.timed_out) {
      const released = await worker.releaseOwnedLocks();
      console.warn(
        `[hookrelay-worker] Drain timed out (remaining_in_flight=${drainRes.remaining_in_flight}, released_locks=${released}).`,
      );
    } else {
      console.log('[hookrelay-worker] All in-flight deliveries drained cleanly.');
    }

    await worker.stop();
    await rateLimiter.close();
    await closeRedis();
    if (probeServer) {
      await new Promise<void>((resolve) => probeServer!.close(() => resolve()));
    }
    await closeDatabase();
    console.log('[hookrelay-worker] Shutdown complete.');
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

// Allow direct invocation via `node dist/worker.js`
if (process.argv[1] && process.argv[1].endsWith('worker.js')) {
  void runStandaloneWorker().catch((err) => {
    console.error('[hookrelay-worker] Fatal error:', err.message);
    process.exit(1);
  });
}
