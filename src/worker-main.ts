import http from 'node:http';
import { loadConfig } from './config/loader.js';
import { initDatabase, closeDatabase } from './db/connection.js';
import { DeliveryWorker } from './delivery/worker.js';
import { EndpointRateLimiter } from './delivery/rate-limiter.js';

export async function runStandaloneWorker(options: {
  configPath?: string;
  dbUrl?: string;
  workerId?: string;
  healthPort?: number;
} = {}): Promise<void> {
  console.log('');
  console.log('  ∿  hookdash worker (scalable delivery pod)');
  console.log('  ──────────────────────────────────────────');
  console.log('');

  const config = loadConfig({
    configPath: options.configPath,
    dbPath: options.dbUrl,
  });

  await initDatabase(config);
  const rateLimiter = new EndpointRateLimiter(config.redis);
  const worker = new DeliveryWorker(config, rateLimiter, options.workerId);
  await worker.start();

  // Optional lightweight HTTP liveness/diagnostics probe for Docker / Kubernetes
  let probeServer: http.Server | null = null;
  const healthPort =
    options.healthPort ??
    (process.env.WORKER_HEALTH_PORT ? parseInt(process.env.WORKER_HEALTH_PORT, 10) : 0);

  if (healthPort && !Number.isNaN(healthPort) && healthPort > 0) {
    probeServer = http.createServer((req, res) => {
      if (req.url === '/health' || req.url === '/ready') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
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
      console.log(`  🩺 Worker health probe: http://0.0.0.0:${healthPort}/health`);
    });
  }

  const shutdown = async (signal: string) => {
    console.log(`\n[hookdash-worker] ${signal} received, draining in-flight deliveries...`);
    await worker.stop();
    await worker.drain();
    await rateLimiter.close();
    if (probeServer) {
      await new Promise<void>((resolve) => probeServer!.close(() => resolve()));
    }
    await closeDatabase();
    console.log('[hookdash-worker] Shutdown complete.');
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

// Allow direct invocation via `node dist/worker.js`
if (process.argv[1] && process.argv[1].endsWith('worker.js')) {
  void runStandaloneWorker().catch((err) => {
    console.error('[hookdash-worker] Fatal error:', err.message);
    process.exit(1);
  });
}
