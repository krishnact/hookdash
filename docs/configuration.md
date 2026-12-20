# Configuration & Backups

[← Back to README](../README.md)

Configuration precedence (highest to lowest):

1. **CLI flags** (`--port`, `--host`, `--db`, `--config`)
2. **YAML config file** (`--config`, `./hookdash.config.yml`, `./hookdash.config.yaml`, or `./.hookdash.yml`)
3. **Environment fallbacks** (`DATABASE_URL`, `REDIS_URL`)
4. **Built-in schema defaults**

Strings in YAML support `${ENV_VAR}` interpolation.

---

## `hookdash.config.yml` Reference

A starter file with two working example sources and destinations is available in [`hookdash.config.example.yml`](../hookdash.config.example.yml).

```yaml
server:
  port: 9090                     # default: 9090
  host: 0.0.0.0                  # default: 0.0.0.0

database:
  url: ${DATABASE_URL}           # default: postgres://hookdash:hookdash@localhost:5432/hookdash
  pool_size: 20                  # pg pool max connections per process (1-200, default: 20)

delivery:
  poll_interval: 1000            # fallback poll interval in ms (100-60000, default: 1000)
  concurrency: 25                # max parallel in-flight deliveries per worker (1-500, default: 25)
  default_max_in_flight: 5       # default cap per receiver to isolate slow endpoints (0-500; 0 = unlimited)
  default_timeout: 30000         # HTTP request timeout in ms (1000-120000, default: 30000)
  default_max_retries: 8         # retries before dead-letter (0-50, default: 8)
  retry_base_delay_ms: 1000      # backoff base delay in ms (100-3600000, default: 1000)
  retry_max_delay_ms: 3600000    # backoff max cap in ms (100-86400000, default: 3600000)
  retry_jitter_factor: 0.25      # random jitter 0-1 (default: 0.25)
  retry_backoff_multiplier: 2    # exponential multiplier 1-10 (default: 2)
  circuit_failure_threshold: 5   # consecutive failures to open circuit (1-100, default: 5)
  circuit_cooldown_ms: 60000     # open circuit cooldown in ms (1000-3600000, default: 60000)

# Optional Redis for distributed rate limiting (falls back to memory if unreachable)
redis:
  url: ${REDIS_URL}
  key_prefix: hookdash:rl        # default: hookdash:rl

# Automatic PostgreSQL event retention cleanup
retention:
  enabled: true                  # default: true
  retention_days: 30             # 1-3650, default: 30
  keep_dead_letter: true         # preserve events with dead-letter deliveries (default: true)
  cleanup_interval_minutes: 60   # 5-1440, default: 60
  batch_size: 500                # 50-5000, default: 500

# Optional seeded sources (can also be managed completely in the Dashboard UI)
sources:
  - name: stripe                 # lowercase alphanumeric + hyphens only
    provider: stripe             # stripe | github | twilio | shopify | generic
    signing_secret: ${STRIPE_WEBHOOK_SECRET}
    rate_limit:
      count: 100                 # max incoming events per window (1-100000)
      window_sec: 60             # window duration in seconds (1-86400)
    endpoints:
      - url: https://api.example.com/webhooks/stripe
        events: ["payment_intent.*", "charge.*"]
        headers:
          X-Custom-Source: hookdash
        timeout_ms: 15000
        max_retries: 8
        max_in_flight: 10        # optional per-endpoint override (1-500)
        drain_policy: fifo       # fifo (default) | lifo | random
        rate_limit:
          count: 5               # max outbound deliveries per window
          window_sec: 60
        batch:
          size: 10               # 2-500 events per batched POST
          window_ms: 2000        # 100-300000 ms max wait before flushing partial batch
        transform: |
          if (matchField('data.object.currency', 'neq', 'usd')) {
            return { drop: true, reason: 'non-USD event skipped' };
          }
          return {
            payload: { type: event_type, id: payload.id, amount: getField('data.object.amount', 0) },
            headers: { ...headers, 'x-transformed': 'true' }
          };
```

> **Note:** Retry, delivery, `default_max_in_flight`, and retention settings edited in the Dashboard (**Operations → Settings**) are persisted in PostgreSQL (`settings` table) and override YAML defaults at runtime without restarting. Disabling a YAML-seeded source in the UI also persists across restarts.

---

## Environment Variables Reference

| Variable | Default | Description |
|---|---|---|
| `SERVER_BIND_IP` | *(required in Compose)* | Specific host IP (LAN/VPN/Tailscale) to publish port `9090` alongside `127.0.0.1`. Do **not** set to `127.0.0.1` or `0.0.0.0`. |
| `HOOKDASH_PORT` | `9090` | Host port mapped to container port `9090` in `docker-compose.yml`. |
| `HOOKDASH_REPO_URL` | `https://github.com/krishnact/hookdash.git#main` | Git URL/branch used by Docker Compose to build the image. |
| `HOOKDASH_USERNAME` | *(unset)* | Dashboard & API HTTP Basic Auth username. Must be paired with `HOOKDASH_PASSWORD`. |
| `HOOKDASH_PASSWORD` | *(unset)* | Dashboard & API HTTP Basic Auth password. Leave **both** blank to disable auth. |
| `HOOKDASH_METRICS_PUBLIC` | `false` | Set to `true` to allow unauthenticated scraping of `GET /metrics` when Basic Auth is enabled. |
| `HOOKDASH_EMBED_WORKER` | `true` (`false` in Compose) | Set to `false` on API nodes when running separate `hookdash worker` pods. |
| `DATABASE_URL` | `postgres://hookdash:hookdash@localhost:5432/hookdash` | PostgreSQL 19 connection string. |
| `POSTGRES_USER` | `hookdash` | PostgreSQL container user (`docker-compose.yml`). |
| `POSTGRES_PASSWORD` | `hookdash` | PostgreSQL container password (`docker-compose.yml`). |
| `POSTGRES_DB` | `hookdash` | PostgreSQL container database name (`docker-compose.yml`). |
| `REDIS_URL` | *(unset)* | Optional Redis URL (e.g. `redis://redis:6379` or `rediss://...`). |
| `DATA_DIR` | `./data` | Base local folder for `postgres/`, `redis/`, and `spool/` bind mounts. |
| `SPOOL_DIR` | `./data/spool` (`/app/spool` in Compose) | Directory for durable write-ahead disk spool. |
| `WORKER_REPLICAS` | `2` | Default replica count for the `worker` service in `docker-compose.yml`. |
| `WORKER_HEALTH_PORT` | `0` (`9091` in Compose) | Optional HTTP health probe port for standalone workers (`/health`, `/ready`). |
| `SHUTDOWN_PRE_STOP_MS` | `0` | Delay (ms) after marking `/readyz` as `503` before closing HTTP sockets (use `3000` behind Caddy). |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `30000` | Max time (ms) during `SIGTERM`/`SIGINT` to drain the disk spool and outgoing delivery queue. |

---

## CLI Reference

```bash
# Start API + Dashboard server (embedded worker enabled by default)
hookdash start [options]
  -p, --port <port>      Server port
  -h, --host <host>      Server host
  -c, --config <path>    Path to YAML config file
  -d, --db <url>         PostgreSQL connection URL
  --no-worker            Disable embedded delivery worker

# Start a standalone outgoing delivery worker pod
hookdash worker [options]
  -c, --config <path>    Path to YAML config file
  -d, --db <url>         PostgreSQL connection URL
  --id <workerId>        Custom worker ID (default: <hostname>-<pid>-<nanoid>)
  --health-port <port>   Optional HTTP probe port (/health, /ready)

# Create starter hookdash.config.yml with two working example sources & destinations
hookdash init
```

---

## Portable Data Folders & Backups

`docker-compose.yml` uses **bind mounts** (no named Docker volumes) rooted at `${DATA_DIR:-./data}`:

| Host Path | Container Path | Contents |
|---|---|---|
| `./data/postgres` | `/var/lib/postgresql` | PostgreSQL 19 cluster data (PG 19 requires mounting `/var/lib/postgresql`, **not** `/var/lib/postgresql/data`) |
| `./data/redis` | `/data` | Redis append-only file (`appendonly yes`) |
| `./data/spool` | `/app/spool` | Durable write-ahead disk spool (`pending/`, `rejected/`, `.tmp/`) |

**Backup PostgreSQL (online, consistent):**

```bash
docker compose exec -T postgres pg_dump -U hookdash -d hookdash | gzip > backup-$(date +%F).sql.gz
```

**Restore PostgreSQL:**

```bash
gunzip -c backup-2026-12-20.sql.gz | docker compose exec -T postgres psql -U hookdash -d hookdash
```

**Cold backup / migrate entire stack to a new machine:**

```bash
docker compose down
tar czf hookdash-portable-$(date +%F).tar.gz data/ .env hookdash.config.yml docker-compose.yml
```

Copy the archive to the new host, extract, update `SERVER_BIND_IP` in `.env` if needed, and run `docker compose up -d`.

### Migration Scripts (All Data)

Use the bundled migration scripts to export/import PostgreSQL 19, the durable disk spool, and `hookdash.config.yml` (auto-detects Docker Compose `postgres` or falls back to `DATABASE_URL`):

```bash
# Linux / macOS
sh scripts/export-data.sh                          # creates hookdash-migration-YYYYMMDD-HHMMSS.tar.gz
sh scripts/import-data.sh hookdash-migration-*.tar.gz
```

```powershell
# Windows (PowerShell)
.\scripts\export-data.ps1                          # creates hookdash-migration-YYYYMMDD-HHMMSS.zip
.\scripts\import-data.ps1 -Archive .\hookdash-migration-*.zip
```

> Copy your `.env` separately over a secure channel — migration archives intentionally exclude `.env`.

### One-Click Config Backup (UI & API)

In **Operations → Settings → Backup & Restore** (or via `/api/backup/export` & `/api/backup/import`), download a portable `hookdash-backup-YYYY-MM-DD.json` containing all sources, endpoints, hashed auth tokens, settings, and cron jobs.
- Optionally check **Include pending & retrying events** to carry over queued work.
- **Delivered (`success`) events are never exported or imported.**
