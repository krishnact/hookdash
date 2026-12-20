import { Command } from 'commander';
import { loadConfig } from './config/loader.js';
import { createServer } from './server.js';
import { DeliveryWorker } from './delivery/worker.js';
import { closeDatabase } from './db/connection.js';
import { runStandaloneWorker } from './worker-main.js';

const program = new Command();

program
  .name('hookdash')
  .description('Self-hosted webhook gateway powered by PostgreSQL 19')
  .version('0.2.0');

program
  .command('start')
  .description('Start the hookdash API/dashboard server')
  .option('-p, --port <port>', 'Server port', parseInt)
  .option('-h, --host <host>', 'Server host')
  .option('-c, --config <path>', 'Path to config file')
  .option('-d, --db <url>', 'PostgreSQL connection URL')
  .option('--no-worker', 'Disable embedded delivery worker (run separate `hookdash worker` pods)')
  .action(async (options) => {
    try {
      console.log('');
      console.log('  ∿  hookdash v0.2.0 (PostgreSQL 19)');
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
        options.worker !== false && process.env.HOOKDASH_EMBED_WORKER !== 'false';

      let worker: DeliveryWorker | null = null;
      if (embedWorker) {
        worker = new DeliveryWorker(config, app.rateLimiter);
        app.getInFlightCount = () => worker!.inFlightCount;
        app.getWorkerDiagnostics = () => worker!.getDiagnostics();
        app.forceWakeWorker = () => worker!.forceWake();
        await worker.start();
      } else {
        console.log('[hookdash] Embedded worker disabled (expecting external `hookdash worker` pods)');
        app.forceWakeWorker = async () => {
          await app.db.query("SELECT pg_notify('hookdash_queue_wake', 'api-wake')").catch(() => {});
          return { dispatched: 0, in_flight_count: 0 };
        };
      }

      await app.retentionCleaner.start();
      app.cronScheduler.start();

      const shutdown = async (signal: string) => {
        console.log(`\n[hookdash] ${signal} received, shutting down...`);
        app.cronScheduler.stop();
        if (worker) {
          await worker.stop();
        }
        app.retentionCleaner.stop();
        await app.close();
        await closeDatabase();
        console.log('[hookdash] Goodbye! 👋');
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
        console.log('  ℹ  No sources configured in YAML. Create sources in the dashboard or add them to hookdash.config.yml.');
        console.log('');
      }
    } catch (err) {
      console.error('[hookdash] Failed to start:', (err as Error).message);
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
      console.error('[hookdash-worker] Failed to start:', (err as Error).message);
      process.exit(1);
    }
  });

program
  .command('init')
  .description('Create an example hookdash.config.yml in the current directory')
  .action(async () => {
    const { writeFileSync, existsSync } = await import('node:fs');
    const configPath = 'hookdash.config.yml';

    if (existsSync(configPath)) {
      console.log(`[hookdash] ${configPath} already exists. Skipping.`);
      return;
    }

    const exampleConfig = `# hookdash configuration (PostgreSQL 19)

server:
  port: 9090
  host: 0.0.0.0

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

# Optional Redis for distributed per-endpoint/per-source rate limiting
# redis:
#   url: \${REDIS_URL}
#   key_prefix: hookdash:rl

sources:
  - name: my-service
    provider: generic
    signing_secret: my-secret-key
    endpoints:
      - url: http://localhost:3000/hooks
`;

    writeFileSync(configPath, exampleConfig);
    console.log(`[hookdash] Created ${configPath}`);
    console.log('[hookdash] Set DATABASE_URL and run: hookdash start');
  });

program.parse();
