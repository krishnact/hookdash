import { Command } from 'commander';
import { loadConfig } from './config/loader.js';
import { createServer } from './server.js';
import { DeliveryWorker } from './delivery/worker.js';
import { closeDatabase } from './db/connection.js';
import { closeRedis } from './redis.js';
import { runStandaloneWorker } from './worker-main.js';
import { runStandaloneIngest } from './ingest-main.js';
import { systemState } from './system-state.js';
import { getLiveRuntimeLimits } from './runtime-limits.js';

const program = new Command();

program
  .name('hookrelay')
  .description('Self-hosted webhook gateway powered by PostgreSQL 19')
  .version('0.2.0');

program
  .command('start')
  .description('Start the hookrelay API/dashboard server')
  .option('-p, --port <port>', 'Server port', parseInt)
  .option('-h, --host <host>', 'Server host')
  .option('-c, --config <path>', 'Path to config file')
  .option('-d, --db <url>', 'PostgreSQL connection URL')
  .option('--no-worker', 'Disable embedded delivery worker (run separate `hookrelay worker` pods)')
  .action(async (options) => {
    try {
      console.log('');
      console.log('  ∿  hookrelay v0.2.0 (PostgreSQL 19)');
      console.log('  ──────────────────────────────────');
      console.log('');

      const config = loadConfig({
        configPath: options.config,
        port: options.port,
        host: options.host,
        dbPath: options.db,
      });

      const app = await createServer(config);

      const embedWorker =
        options.worker !== false && process.env.HOOKRELAY_EMBED_WORKER !== 'false';

      let worker: DeliveryWorker | null = null;
      if (embedWorker) {
        worker = new DeliveryWorker(config, app.rateLimiter);
        app.getInFlightCount = () => worker!.inFlightCount;
        app.getWorkerDiagnostics = () => worker!.getDiagnostics();
        app.forceWakeWorker = () => worker!.forceWake();
        await worker.start();
      } else {
        console.log('[hookrelay] Embedded worker disabled (expecting external `hookrelay worker` pods)');
        app.forceWakeWorker = async () => {
          await app.db.query("SELECT pg_notify('hookrelay_queue_wake', 'api-wake')").catch(() => {});
          return { dispatched: 0, in_flight_count: 0 };
        };
      }

      await app.retentionCleaner.start();
      app.cronScheduler.start();

      let shuttingDown = false;
      const shutdown = async (signal: string) => {
        if (shuttingDown) {
          console.log(`[hookrelay] ${signal} received again, shutdown already in progress...`);
          return;
        }
        shuttingDown = true;

        const liveLimits = getLiveRuntimeLimits();
        const preStopMs = liveLimits.shutdown_pre_stop_ms;
        const drainTimeoutMs = liveLimits.shutdown_drain_timeout_ms;
        const deadline = Date.now() + preStopMs + drainTimeoutMs;

        console.log(`\n[hookrelay] ${signal} received, starting graceful shutdown (drain timeout: ${drainTimeoutMs}ms)...`);

        // 1. Immediately mark instance shutting_down so /readyz and /api/health return 503
        systemState.markShuttingDown(`${signal} received`);

        // 2. Optional grace window so Caddy / load balancers observe 503 before sockets close
        if (preStopMs > 0) {
          console.log(`[hookrelay] Waiting ${preStopMs}ms pre-stop window for load balancer deregistration...`);
          await new Promise<void>((resolve) => setTimeout(resolve, preStopMs));
        }

        // 3. Stop background schedulers so no new jobs start
        app.cronScheduler.stop();
        app.retentionCleaner.stop();

        // 4. Stop accepting new HTTP requests without tearing down DB/spool/rate-limiter yet
        if (app.server.listening) {
          await new Promise<void>((resolve) => {
            app.server.close(() => resolve());
            (app.server as any).closeIdleConnections?.();
          });
          console.log('[hookrelay] Stopped accepting new HTTP connections.');
        }

        // 5. Drain durable disk spool into PostgreSQL before stopping the worker
        app.webhookSpool.stop();
        let spoolRemaining = app.webhookSpool.getStatus().pending_files;
        if (spoolRemaining > 0) {
          console.log(`[hookrelay] Draining ${spoolRemaining} pending disk spool event(s) into PostgreSQL...`);
        }
        while (spoolRemaining > 0 && Date.now() < deadline) {
          const res = await app.webhookSpool.drainOnce();
          spoolRemaining = res.remaining;
          if (spoolRemaining === 0) break;
          if (res.drained === 0 && res.rejected === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
          }
        }
        if (spoolRemaining > 0) {
          console.warn(`[hookrelay] Spool drain timed out with ${spoolRemaining} file(s) safely remaining on disk.`);
        } else {
          console.log('[hookrelay] Disk spool drained.');
        }

        // 6. Drain embedded delivery worker (in-flight + due queued rows) up to remaining timeout
        if (worker) {
          await worker.stopScheduling();
          const remainingMs = Math.max(0, deadline - Date.now());
          console.log(`[hookrelay] Draining outgoing delivery queue (up to ${remainingMs}ms)...`);
          const drainRes = await worker.drainQueueUntilEmpty(remainingMs);
          if (drainRes.timed_out) {
            const released = await worker.releaseOwnedLocks();
            console.warn(
              `[hookrelay] Queue drain timed out (in_flight=${drainRes.remaining_in_flight}, due=${drainRes.remaining_due}, released_locks=${released}).`,
            );
          } else {
            console.log('[hookrelay] Outgoing delivery queue drained cleanly.');
          }
          await worker.stop();
        }

        // 7. Close Fastify hooks (SSE listener, rate limiter) and PostgreSQL pool
        await app.close();
        await closeRedis();
        await closeDatabase();
        console.log('[hookrelay] Goodbye! 👋');
        process.exit(0);
      };

      process.on('SIGINT', () => { void shutdown('SIGINT'); });
      process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

      await app.listen({
        port: config.server.port,
        host: config.server.host,
      });

      const displayHost = config.server.host === '0.0.0.0' ? 'localhost' : config.server.host;
      console.log('');
      console.log(`  🪝 Webhook endpoint: http://${displayHost}:${config.server.port}/webhook/:source`);
      console.log(`  📊 Dashboard:        http://${displayHost}:${config.server.port}`);
      console.log(`  📡 API:              http://${displayHost}:${config.server.port}/api/health`);
      console.log('');

      if (config.sources.length === 0) {
        console.log('  ℹ  No sources configured in YAML. Create sources in the dashboard or add them to hookrelay.config.yml.');
        console.log('');
      }
    } catch (err) {
      console.error('[hookrelay] Failed to start:', (err as Error).message);
      process.exit(1);
    }
  });

program
  .command('worker')
  .description('Run a standalone scalable outgoing webhook delivery worker pod')
  .option('-c, --config <path>', 'Path to config file')
  .option('-d, --db <url>', 'PostgreSQL connection URL')
  .option('--id <workerId>', 'Custom worker ID')
  .option('--health-port <port>', 'Optional HTTP health probe port', parseInt)
  .action(async (options) => {
    try {
      await runStandaloneWorker({
        configPath: options.config,
        dbUrl: options.db,
        workerId: options.id,
        healthPort: options.healthPort,
      });
    } catch (err) {
      console.error('[hookrelay-worker] Failed to start:', (err as Error).message);
      process.exit(1);
    }
  });

program
  .command('ingest')
  .description('Run an isolated webhook ingestion server backed by the segmented append-only WAL')
  .option('-p, --port <port>', 'Ingest server port', parseInt)
  .option('-h, --host <host>', 'Ingest server host')
  .option('-c, --config <path>', 'Path to config file')
  .option('-d, --db <url>', 'PostgreSQL connection URL')
  .option('--wal-dir <dir>', 'Segmented WAL directory (default: ./data/wal)')
  .action(async (options) => {
    try {
      await runStandaloneIngest({
        configPath: options.config,
        dbUrl: options.db,
        port: options.port,
        host: options.host,
        walDir: options.walDir,
      });
    } catch (err) {
      console.error('[hookrelay-ingest] Failed to start:', (err as Error).message);
      process.exit(1);
    }
  });

program
  .command('init')
  .description('Create an example hookrelay.config.yml in the current directory')
  .action(async () => {
    const { writeFileSync, existsSync } = await import('node:fs');
    const configPath = 'hookrelay.config.yml';

    if (existsSync(configPath)) {
      console.log(`[hookrelay] ${configPath} already exists. Skipping.`);
      return;
    }

    const exampleConfig = `# hookrelay configuration (PostgreSQL 19)

server:
  port: 9090
  host: 0.0.0.0

# logging:
#   level: info
#   format: pretty
#   file: ./logs/hookrelay.log
#   rotate:
#     size: 10m
#     frequency: daily
#     count: 7

database:
  url: \${DATABASE_URL}
  pool_size: 20

delivery:
  poll_interval: 1000            # fallback poll interval (ms) for retries/probes
  concurrency: 25                # max parallel in-flight deliveries (1-500)
  default_timeout: 30000         # ms per delivery attempt
  default_max_retries: 8         # max retries before dead letter
  retry_base_delay_ms: 1000      # exponential backoff base delay (ms)
  retry_max_delay_ms: 3600000    # max backoff delay cap (ms)
  retry_jitter_factor: 0.25      # random jitter factor (0-1)
  retry_backoff_multiplier: 2    # exponential backoff multiplier
  circuit_failure_threshold: 5   # consecutive failures to open circuit
  circuit_cooldown_ms: 60000     # open circuit cooldown (ms)

retention:
  enabled: true
  retention_days: 30
  keep_dead_letter: true
  cleanup_interval_minutes: 60
  batch_size: 500

# Redis is required for routing cache and distributed rate limiting
redis:
  url: \${REDIS_URL}
  key_prefix: hookrelay:rl

# Two working example sources, destinations, and routers (start receiver with: node examples/receiver.mjs)
sources:
  - name: example-orders
    provider: generic
    rate_limit:
      count: 60
      window_sec: 60

  - name: example-payments
    provider: stripe
    # signing_secret: \${STRIPE_WEBHOOK_SECRET}

endpoints:
  - url: http://localhost:3001/webhooks/orders
    events: ["order.*"]
    headers:
      X-Example-Route: orders
    transform: |
      if (matchField('status', 'cancelled')) {
        return { payload, decisions: { drop: true, reason: 'Cancelled order skipped' } };
      }
      return {
        payload: {
          ...payload,
          forwarded_from: source_name,
          routed_by: router.name,
          order_total: getField('total', 0),
        },
      };

  - url: http://localhost:3001/webhooks/payments
    events: ["payment_intent.*", "charge.*"]
    rate_limit:
      count: 10
      window_sec: 60
    headers:
      X-Example-Route: payments

routers:
  - name: example-orders
    sources: [example-orders]
    endpoints: [http://localhost:3001/webhooks/orders]
    events: ["order.*"]

  - name: example-payments
    sources: [example-payments]
    endpoints: [http://localhost:3001/webhooks/payments]
    events: ["payment_intent.*", "charge.*"]
`;

    writeFileSync(configPath, exampleConfig);
    console.log(`[hookrelay] Created ${configPath}`);
    console.log('[hookrelay] Set DATABASE_URL and run: hookrelay start');
  });

program.parse();
