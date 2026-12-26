# Configuration & Backups

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md)

Configuration precedence (highest to lowest):

1. **CLI flags** (`--port`, `--host`, `--db`, `--config`)
2. **YAML config file** (`--config`, `./hookrelay.config.yml`, `./hookrelay.config.yaml`, or `./.hookrelay.yml`)
3. **Environment fallbacks** (`DATABASE_URL`, `REDIS_URL`)
4. **Built-in schema defaults**

Strings in YAML support `${ENV_VAR}` interpolation.

---

## Optional `hookrelay.config.yml` Reference

`hookrelay.config.yml` is **strictly optional** — normal configuration, sources, endpoints, users, SSO providers, and live runtime limits are all managed via `.env` and the Web UI (persisted in PostgreSQL).

If you prefer declarative GitOps seeding of starter sources, endpoints, and routers, an example file is available at [`examples/hookrelay.config.example.yml`](../examples/hookrelay.config.example.yml). To opt in under Docker Compose, uncomment the `./hookrelay.config.yml:/app/hookrelay.config.yml:ro` mount in `docker-compose.yml`. Top-level `endpoints` and `routers` describe n×n mapping explicitly. Additional importable JSON sets live under [`examples/import/`](../examples/import/README.md); each set uses one shared name prefix and must be imported together.

```yaml
server:
  port: 9090                     # default: 9090
  host: 0.0.0.0                  # default: 0.0.0.0

database:
  url: ${DATABASE_URL}           # default: postgres://hookrelay:hookrelay@localhost:5432/hookrelay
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

# Redis is required for routing cache and distributed rate limiting
redis:
  url: ${REDIS_URL}              # default: redis://localhost:6379
  key_prefix: hookrelay:rl        # default: hookrelay:rl

# Automatic PostgreSQL event retention cleanup
retention:
  enabled: true                  # default: true
  retention_days: 30             # 1-3650, default: 30
  keep_dead_letter: true         # preserve events with dead-letter deliveries (default: true)
  cleanup_interval_minutes: 60   # 5-1440, default: 60
  batch_size: 500                # 50-5000, default: 500

# Optional seeded sources, endpoints, and routers (can also be managed completely in the Dashboard UI)
sources:
  - name: stripe                 # lowercase alphanumeric + hyphens only
    provider: stripe             # stripe | github | twilio | shopify | generic
    signing_secret: ${STRIPE_WEBHOOK_SECRET}
    rate_limit:
      count: 100                 # max incoming events per window (1-100000)
      window_sec: 60             # window duration in seconds (1-86400)

endpoints:
  - url: https://api.example.com/webhooks/stripe
    domain_id: dom_acme          # optional; owned by the organization (editable in Site Admin → Organizations)
    event_type: payment.created  # optional; used with domain_id for registry routing
    events: ["payment_intent.*", "charge.*"]
    headers:
      X-Custom-Source: hookrelay
    timeout_ms: 15000            # total HTTP timeout, 1000-120000 (default 30000)
    connect_timeout_ms: 5000     # TCP/TLS handshake timeout, 100-120000, must be <= timeout_ms (default min(10000, timeout_ms))
    allow_insecure_tls: false    # accept self-signed certificates for this endpoint only (default false)
    max_retries: 8
    max_in_flight: 10            # optional per-endpoint override (1-500)
    initial_delay_ms: 0          # optional delay after receipt time in ms (0-86400000; 0 = immediate)
    drain_policy: fifo           # fifo (default) | lifo | random
    rate_limit:
      count: 5                   # max outbound deliveries per window
      window_sec: 60
    batch:
      size: 10                   # 2-500 events per batched POST
      window_ms: 2000            # 100-300000 ms max wait before flushing partial batch
    transform_failure_policy: park  # park (default) | passthrough
    transform: |
      if (matchField('data.object.currency', 'neq', 'usd')) {
        return { payload, decisions: { drop: true, reason: 'non-USD event skipped' } };
      }
      return {
        payload: { type: event_type, id: payload.id, amount: getField('data.object.amount', 0), router: router.name },
        headers: { ...headers, 'x-transformed': 'true' }
      };

routers:
  - name: stripe-payments
    sources: [stripe]
    endpoints: [https://api.example.com/webhooks/stripe]
    events: ["payment_intent.*", "charge.*"]
    transform_failure_policy: park  # park (default) | passthrough
    transform: |
      return {
        payload: { ...payload, routed_by: router.name },
        decisions: {
          exclude_endpoints: ['https://api.example.com/webhooks/stripe-audit'],
          delay_ms: 0,
          max_retries: 5,
          dedupe_key: getField('id', event.id)
        }
      };
```

> **Note:** Retry, delivery, `default_max_in_flight`, and retention settings edited in the Dashboard (**Administration → Platform Settings**) are persisted in PostgreSQL (`settings` table) and override YAML defaults at runtime without restarting. Disabling a YAML-seeded source in the UI also persists across restarts.

### Initial delivery delay

`initial_delay_ms` holds the first delivery until `received_at + delay`. `0` delivers immediately. The gate is stored on the delivery as `first_eligible_at`, separate from retry backoff (`next_retry_at`).

- A WAL or spool backlog uses the original receipt time. If that time plus the delay is already in the past when the row is inserted, the worker claims it immediately.
- The timestamp is in PostgreSQL, so a restart does not extend the wait.
- Replay, bulk retry, and Diagnostics → Release Deferred clear the gate and deliver now.
- Editing the endpoint delay, including a YAML value applied only when the endpoint is first seeded, does not move deliveries already queued.

### Router transform decisions

Router scripts return `{ payload, decisions }`. The router transform runs once per matched router when the event is ingested. `decisions` can drop the event, include or exclude endpoints by id/name/URL, add `delay_ms`, wait until `defer_until`, override `max_retries`, or set a `dedupe_key`. Endpoint transforms still reshape payload and headers, and may drop a single delivery.

Replay and bulk retry skip delay, defer, and dedupe. They still honor drop and include/exclude.

If a transform throws, `transform_failure_policy` chooses the outcome. `park` (default) stores the delivery as Transform Failed. `passthrough` continues as if that transform was not configured. After the script is fixed, **Reprocess Transform Failed** re-runs the current transform and keeps the original receipt and delivery timestamps.

Future decision fields: `hold`, `skip_batch`, `priority`, `batch_key`, `rate_limit_key`, `timeout_ms`, `tags` / `note`, `split`, and `dead_letter_endpoint`.

---

## Logging

The API (`hookrelay start`) and ingest (`hookrelay ingest`) processes log with Pino. The default is one line per event on stdout. Set `logging.file` to also append every event to a rotating file. Rotated files are JSON, one object per line, so they stay easy to ship to a collector.

Rotation uses both limits together: a file rolls when it reaches `rotate.size` or when `rotate.frequency` elapses, whichever comes first. `rotate.count` is how many rolled files to keep besides the file currently being written. Rolled names look like `hookrelay.2026-12-21.1.log`. The directory is created if it is missing.

`LOG_LEVEL`, `LOG_FORMAT`, `LOG_FILE`, `LOG_ROTATE_SIZE`, `LOG_ROTATE_FREQUENCY`, and `LOG_ROTATE_COUNT` override the YAML block. `LOG_FORMAT=one-line` is the same as `pretty`.

### JSON

```yaml
logging:
  level: info                 # fatal | error | warn | info | debug | trace
  format: json                # one JSON object per line on stdout
  file: /var/log/hookrelay/hookrelay.log
  rotate:
    size: 20m                 # 512k, 20m, 1g, or a number of megabytes
    frequency: daily          # daily | hourly | milliseconds (>= 1000)
    count: 14                 # rolled files to keep, excluding the active file
```

```json
{"level":30,"time":1766364781000,"pid":18,"hostname":"api-1","msg":"incoming webhook"}
```

### One line

```yaml
logging:
  level: info
  format: pretty              # one readable line per event on stdout
  file: /var/log/hookrelay/hookrelay.log
  rotate:
    size: 10m
    frequency: daily
    count: 7
```

```text
[18:53:01] INFO: incoming webhook
```

With `format: pretty`, stdout is the one-line form above. The rotating file is still JSON, matching the JSON example, so archived logs stay machine-readable.

---

## Environment Variables Reference

| Variable | Default | Description |
|---|---|---|
| `SERVER_BIND_IP` | *(required in Compose)* | Specific host IP (LAN/VPN/Tailscale) to publish port `9090` alongside `127.0.0.1`. Do **not** set to `127.0.0.1` or `0.0.0.0`. |
| `HOOKRELAY_PORT` | `9090` | Host port mapped to container port `9090` in `docker-compose.yml`. |
| `HOOKRELAY_REPO_URL` | `https://github.com/krishnact/hookrelay.git#main` | Git URL/branch used by Docker Compose to build the image. |
| `HOOKRELAY_USERNAME` | *(unset)* | Env super-admin username (only principal allowed to manage local users and SSO/OIDC providers). Must be paired with `HOOKRELAY_PASSWORD`. |
| `HOOKRELAY_PASSWORD` | *(unset)* | Env super-admin password. Rotating it immediately invalidates existing env-admin sessions. |
| `OIDC_STATE_SECRET` | *(derived from `HOOKRELAY_PASSWORD`)* | Optional shared HMAC secret for OIDC PKCE transaction cookies (`hr_oidc_tx`) across multiple API replicas when `HOOKRELAY_PASSWORD` is unset. |
| `HOOKRELAY_METRICS_API_KEY` | *(generated by init-env)* | Dedicated Prometheus scrape key for `GET /metrics`. Send `Authorization: Bearer <key>` or `X-API-Key: <key>`. Dashboard admin credentials are not accepted. |
| `HOOKRELAY_METRICS_PUBLIC` | `false` | **Starting default** (live-editable in **Platform Settings → Limits**). Set `true` to allow unauthenticated scraping of `GET /metrics`. |
| `HOOKRELAY_EMBED_WORKER` | `true` (`false` in Compose) | Set to `false` on API nodes when running separate `hookrelay worker` pods. |
| `DATABASE_URL` | `postgres://hookrelay:hookrelay@localhost:5432/hookrelay` | PostgreSQL 19 connection string. |
| `HOOKRELAY_CRON_PASSWORD` | *(DATABASE_URL password)* | Password for the restricted `hookrelay_cron` role used by SQL cron jobs. The role can `DELETE` only from `events`. |
| `POSTGRES_USER` | `hookrelay` | PostgreSQL container user (`docker-compose.yml`). |
| `POSTGRES_PASSWORD` | `hookrelay` | PostgreSQL container password (`docker-compose.yml`). |
| `POSTGRES_DB` | `hookrelay` | PostgreSQL container database name (`docker-compose.yml`). |
| `REDIS_URL` | `redis://localhost:6379` | Required Redis URL (e.g. `redis://redis:6379` or `rediss://...`). Used for the routing cache and distributed rate limits. |
| `HOOKRELAY_KAFKA_BROKERS` | *(unset)* | **Starting default** for the native reply publisher (live-editable in **Platform Settings → Kafka Reply**). Comma-separated brokers. Unset keeps reply publishing off until Platform Settings enable it. This is separate from the Kafka bridge topics. |
| `HOOKRELAY_KAFKA_CLIENT_ID` | `hookrelay-reply` | **Starting default** Kafka client id for the reply publisher. |
| `HOOKRELAY_KAFKA_SSL` | `false` | **Starting default**. Set `true` to use TLS for the reply publisher. |
| `HOOKRELAY_KAFKA_SASL_MECHANISM` | *(unset)* | **Starting default**. `plain`, `scram-sha-256`, or `scram-sha-512`. Requires username. |
| `HOOKRELAY_KAFKA_SASL_USERNAME` | *(unset)* | **Starting default** SASL username for the reply publisher. |
| `HOOKRELAY_KAFKA_SASL_PASSWORD` | *(unset)* | **Starting default** SASL password for the reply publisher. Saved Settings keep the password in PostgreSQL and never return it from the API. |
| `DATA_DIR` | `./data` | Base local folder for `postgres/`, `redis/`, and `spool/` bind mounts. |
| `PUID` / `PGID` | `1000` / `1000` | Linux uid/gid for every Compose service. `scripts/init-env.sh` and `scripts/init-env.ps1` set these from the current user so Postgres, Redis, the API, ingest, and workers all write bind-mounted data as the same user. |
| `SPOOL_DIR` | `./data/spool` (`/app/spool` in Compose) | Directory for durable write-ahead disk spool (`pending/`, `rejected/`, `recycle-bin/`, `.tmp/`). |
| `INGEST_PORT` | `9092` | Listening port for the isolated `hookrelay ingest` service (`dist/ingest.js`). |
| `INGEST_HOST` | `0.0.0.0` | Bind host for the isolated `hookrelay ingest` service. |
| `WAL_DIR` | `./data/wal` (`/app/wal` in Compose) | Dedicated directory for the segmented append-only WAL, `wal.checkpoint`, `auth-snapshot.json`, `rejected.log`, and `recycle-bin.log`. Do **not** share with `SPOOL_DIR` or across instances. |
| `WAL_SEGMENT_MAX_BYTES` | `67108864` (64 MB) | Size limit at which the active WAL segment rotates to the next `wal-XXXXXX.log` file (this is a rotation threshold, **not** an in-memory buffer). |
| `WAL_GROUP_COMMIT_MS` | `3` | Group-commit `fsync` coalescing window in milliseconds before resolving `202 Accepted` (`0` = strict per-request `fsync`). |
| `WAL_ENABLE_DRAINER` | `true` | Set to `false` to run `hookrelay ingest` in append-only mode without draining into PostgreSQL. |
| `SPOOL_PENDING_WARN_THRESHOLD` | `100000` | **Starting default** (live-editable in **Platform Settings → Limits**). Shows a dashboard warning banner when pending spool files reach this count. |
| `SPOOL_REJECTED_WARN_THRESHOLD` | `100000` | **Starting default** (live-editable in **Platform Settings → Limits**). Shows a dashboard warning banner when rejected spool files reach this count. |
| `SPOOL_REJECTED_MAX_FILES` | `200000` | **Starting default** (live-editable in **Platform Settings → Limits**). Soft cap on `SPOOL_DIR/rejected/`; overflow moves safely to `SPOOL_DIR/recycle-bin/` (`0` = archive immediately). |
| `SPOOL_REJECTED_RETENTION_DAYS` | `7` | **Starting default** (live-editable in **Platform Settings → Limits**). Hourly job moves rejected files older than this many days into `SPOOL_DIR/recycle-bin/` (`0` = disable age-based archiving). |
| `ALLOW_WEBHOOK_LOOPS` | *(unset / `false`)* | **Starting default** (live-editable in **Platform Settings → Limits**). Set `true` to disable the `409 Conflict` self-loop guard on `POST /webhook/:source`. |
| `WORKER_REPLICAS` | `2` | Default replica count for the `worker` service in `docker-compose.yml`. |
| `WORKER_HEALTH_PORT` | `0` (`9091` in Compose) | Optional HTTP health probe port for standalone workers (`/health`, `/ready`). |
| `SHUTDOWN_PRE_STOP_MS` | `0` | **Starting default** (live-editable in **Platform Settings → Limits**). Delay (ms) after marking `/readyz` as `503` before closing HTTP sockets (use `3000` behind Caddy). |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `30000` | **Starting default** (live-editable in **Platform Settings → Limits**). Max time (ms) during `SIGTERM`/`SIGINT` to drain the disk spool and outgoing delivery queue. |
| `LOG_LEVEL` | `info` | Pino level for the API and ingest processes: `fatal`, `error`, `warn`, `info`, `debug`, `trace`. Overrides YAML `logging.level`. |
| `LOG_FORMAT` | `pretty` | `pretty` (one line per event) or `json` (one JSON object per line). `one-line` is an alias of `pretty`. Overrides YAML `logging.format`. |
| `LOG_FILE` | *(unset)* | Also append JSON lines to this rotating file. Overrides YAML `logging.file`. |
| `LOG_ROTATE_SIZE` | `10m` | Roll the file at this size (`512k`, `10m`, `1g`, or megabytes as a number). Overrides YAML `logging.rotate.size`. |
| `LOG_ROTATE_FREQUENCY` | `daily` | `daily`, `hourly`, or a millisecond interval `>= 1000`. Overrides YAML `logging.rotate.frequency`. |
| `LOG_ROTATE_COUNT` | `7` | Rolled files to keep besides the active file (`1–1000`). Overrides YAML `logging.rotate.count`. |
| `BUILDKIT_CONTEXT_KEEP_GIT_DIR` | `1` *(in Compose)* | Preserves `.git` during BuildKit Git URL builds so **Settings → About** displays the real git commit hash without installing `git` in Alpine. |

> **Live Overrides (`Platform Settings → Limits`):** All spool thresholds/caps, `ALLOW_WEBHOOK_LOOPS`, `HOOKRELAY_METRICS_PUBLIC`, and graceful shutdown timers are persisted in PostgreSQL (`settings.runtime_limits`) via `PUT /api/settings/limits` and take effect immediately without restarting. Environment variables above only serve as starting defaults (and restore targets for **Reset to ENV Defaults**).

---

## Disk Spool & Loop Protection

Every accepted `POST /webhook/:source` event is written, `fsync`'d, and SHA-256 read-back verified inside `SPOOL_DIR/pending/` **before** HookRelay returns `202 Accepted`. If a background drain fails because PostgreSQL is down, files remain safely in `pending/`. If an event is rejected during drain (missing/disabled source, source rate limit, invalid signature, or corrupt checksum), it is moved to `SPOOL_DIR/rejected/`.

To prevent runaway floods from filling the disk or stalling `/api/health` and the dashboard, these environment variables control spool bounds, warnings, and loop protection:

| Variable | Default | Valid Range | Behavior |
|---|---|---|---|
| `SPOOL_DIR` | `./data/spool` (`/app/spool` in Compose) | Path | Root directory containing `pending/`, `rejected/`, `recycle-bin/`, and `.tmp/`. Keep this on fast local disk; do **not** share across nodes over NFS. |
| `SPOOL_PENDING_WARN_THRESHOLD` | `100000` | Integer ≥ `1` | Triggers the amber dashboard warning banner and sets `checks.spool.warning = true` / `hookrelay_spool_warning 1` when `pending_files >=` threshold (for example, during a prolonged PostgreSQL outage). |
| `SPOOL_REJECTED_WARN_THRESHOLD` | `100000` | Integer ≥ `1` | Triggers the amber dashboard warning banner and sets `checks.spool.warning = true` / `hookrelay_spool_warning 1` when `rejected_files >=` threshold. |
| `SPOOL_REJECTED_MAX_FILES` | `200000` | Integer ≥ `0` | Cap on files kept in `SPOOL_DIR/rejected/`. When `rejected_files >=` this cap, newly rejected events are **moved atomically to `SPOOL_DIR/recycle-bin/`** instead of deleted — preserving real payloads while keeping a persistent warning active on the dashboard and Prometheus until reviewed or emptied. Set to `0` to send rejected events directly to `recycle-bin/`. |
| `SPOOL_REJECTED_RETENTION_DAYS` | `7` | Integer ≥ `0` | Hourly background task asynchronously scans `rejected/` (bounded yielding `opendir` chunks of up to 1,000 moves / 5,000 checks per pass) and **moves** files older than this many days (plus any excess above `SPOOL_REJECTED_MAX_FILES`) into `SPOOL_DIR/recycle-bin/`. Set to `0` to disable age-based archiving. |
| `ALLOW_WEBHOOK_LOOPS` | unset (`false`) | `'true'` or other | By default, `POST /webhook/:source` checks for outgoing HookRelay delivery headers (`x-hookrelay-delivery-id` or `x-hookrelay-batch: true`) and immediately rejects matches with **`409 Conflict`** before touching auth or disk spool. Set strictly to `true` only if you intentionally forward webhooks from one HookRelay instance into another. |

### Prometheus Telemetry & Alerting

`GET /metrics` is scraped with `HOOKRELAY_METRICS_API_KEY`. The full metric catalog, scrape config, and alert rules are in [Prometheus Metrics](./metrics.md). Redis is required; `hookrelay_redis_connected` is `1` when the shared Redis client is connected.

### How Spool Counting Avoids Blocking

- `/api/health`, `/readyz`, `/api/system/status`, `/api/diagnostics`, and spool gauges on `/metrics` read **O(1) in-memory counters**. WAL gauges list the small set of segment files in `WAL_DIR`.
- At startup, HookRelay stream-counts pre-existing files in `pending/` and `rejected/` asynchronously via `opendir`, stopping at a scan cap of `max(max(pendingWarn, rejectedWarn) * 5, 10000)`. If the cap is hit, `counts_approximate` is `true` and the dashboard renders a `+` suffix (e.g. `10,000+`).
- Pending spool draining streams batches of up to `500` files via async `opendir` and yields between batches.

### Tuning Examples

```env
# High-traffic production (tight disk, discard rejected events right away)
SPOOL_PENDING_WARN_THRESHOLD=2000
SPOOL_REJECTED_WARN_THRESHOLD=500
SPOOL_REJECTED_MAX_FILES=0
SPOOL_REJECTED_RETENTION_DAYS=0

# Debugging / audit window (keep up to 50k rejected files for 14 days)
SPOOL_PENDING_WARN_THRESHOLD=1000
SPOOL_REJECTED_WARN_THRESHOLD=5000
SPOOL_REJECTED_MAX_FILES=50000
SPOOL_REJECTED_RETENTION_DAYS=14

# Intentional HookRelay-to-HookRelay chaining
ALLOW_WEBHOOK_LOOPS=true
```

> **Tip:** Open **Diagnostics → Workers & Spool → Move Rejected to Recycle Bin** (`POST /api/system/spool/clear-rejected`) to safely move rejected files into `spool/recycle-bin` without deleting payloads. Only click **Empty Recycle Bin** (`POST /api/system/spool/empty-recycle-bin` with `{ "confirm": true }`) after inspecting or backing up preserved files. For millions of pre-existing files on disk, direct host commands are fastest.

---

## CLI Reference

```bash
# Start API + Dashboard server (embedded worker enabled by default)
hookrelay start [options]
  -p, --port <port>      Server port
  -h, --host <host>      Server host
  -c, --config <path>    Path to YAML config file
  -d, --db <url>         PostgreSQL connection URL
  --no-worker            Disable embedded delivery worker

# Start an isolated webhook ingestion server backed by the segmented append-only WAL
hookrelay ingest [options]
  -p, --port <port>      Ingest server port (default: 9092)
  -h, --host <host>      Ingest server host (default: 0.0.0.0)
  -c, --config <path>    Path to YAML config file
  -d, --db <url>         PostgreSQL connection URL
  --wal-dir <dir>        Segmented WAL directory (default: ./data/wal)

# Start a standalone outgoing delivery worker pod
hookrelay worker [options]
  -c, --config <path>    Path to YAML config file
  -d, --db <url>         PostgreSQL connection URL
  --id <workerId>        Custom worker ID (default: <hostname>-<pid>-<nanoid>)
  --health-port <port>   Optional HTTP probe port (/health, /ready)

# Create starter hookrelay.config.yml with two working example sources & destinations
hookrelay init

# Reset a local DB user's password and revoke all active sessions
node scripts/reset-password.mjs --username <name> [--password <pass>] [--unlock] [--must-change]
# Inside Docker Compose:
docker compose exec hookrelay node scripts/reset-password.mjs --username <name>
```

---

## Custom Headers (JSON)

The **Custom Headers (JSON)** field (available on **Endpoints**, **Cron Jobs**, and the **Playground**) accepts a **flat JSON object of static string key/value pairs** (`{ "header-name": "value" }`):

```json
{
  "authorization": "Bearer sk_live_example",
  "x-api-key": "your-receiver-key",
  "x-tenant-id": "acme-prod"
}
```

### What IS and IS NOT supported in the UI field

| Feature | Supported? | Notes |
|---|---|---|
| Static string key/value pairs | Yes | Standard HTTP header names and string values |
| Multiple headers | Yes | Any number of keys in one flat JSON object |
| Dynamic context templates (`{{...}}`) | Yes (Endpoints) | Dot-notation & fallbacks (`{{payload.tenant \|\| "default"}}`) resolved from source, endpoint, workspace, request headers, event, delivery, and payload |
| Nested objects or arrays | No | Must be flat `{ "key": "string" }` |
| `${ENV_VAR}` interpolation | No (UI/DB) | Only supported in optional YAML seeding (`examples/hookrelay.config.example.yml`) at startup |
| Comments or trailing commas | No | Must be strict valid JSON |

### Available Context Variables (Headers Templates & Transform Scripts)

Both Endpoint **Custom Headers (JSON)** (`{{path}}` / `{{path || "fallback"}}`) and **Transform Scripts** (as top-level JS globals and inside `context.*`, plus `renderTemplate("...")`) have access to the exact same context:

| Variable / Path | Example | Description |
|---|---|---|
| `source.id`, `source.name`, `source.provider` | `{{source.name}}` | Source ID, slug name, and provider (`stripe`, `github`, etc.) |
| `endpoint.id`, `endpoint.url`, `endpoint.drain_policy`, `endpoint.batch_size`, `endpoint.batch_window_ms` | `{{endpoint.id}}` | Target endpoint metadata |
| `router.id`, `router.name` | `{{router.name}}` | Router that selected this delivery |
| `workspace.id`, `workspace.slug` | `{{workspace.slug}}` | Active workspace/project namespace |
| `request.headers.<name>` | `{{request.headers.x-github-event}}` | Incoming request headers (lowercased) |
| `request.content_type`, `request.received_at`, `request.raw_body`, `request.signature_valid` | `{{request.signature_valid}}` | Incoming HTTP request metadata |
| `event.id`, `event.type`, `event.received_at`, `event.content_type`, `event.signature_valid` | `{{event.type \|\| "unknown"}}` | Persisted event metadata |
| `delivery.id`, `delivery.attempt`, `delivery.attempts`, `delivery.is_batch`, `delivery.batch_size` | `{{delivery.attempt}}` | Delivery attempt metadata (`attempt` is 1-indexed) |
| `payload.<path>` | `{{payload.data.object.id}}` | Parsed JSON payload fields (dot-notation & array indices like `payload.items.0.sku`) |
| Flat aliases | `{{source_name}}`, `{{router_name}}`, `{{event_type}}`, `{{event_id}}`, `{{endpoint_id}}`, `{{workspace_slug}}`, `{{delivery_id}}` | Shorthand aliases for common fields |

**Example — Endpoint Custom Headers (JSON) with context templates:**

```json
{
  "authorization": "Bearer sk_live_example",
  "x-hookrelay-source": "{{source.name}}",
  "x-hookrelay-workspace": "{{workspace.slug}}",
  "x-hookrelay-endpoint": "{{endpoint.id}}",
  "x-tenant-id": "{{payload.data.object.metadata.tenant_id || \"default\"}}",
  "x-orig-signature": "{{request.headers.stripe-signature}}"
}
```

> Headers containing `{{...}}` that resolve to an empty string are automatically omitted (so receivers never get empty `x-tenant-id: ` headers), and CR/LF characters are stripped to prevent header injection. Prototype keys (`__proto__`, `constructor`, `prototype`) are blocked.

### Use lowercase header names

Incoming webhook headers are normalized to lowercase (`normalizeHeaders()`). Custom Headers JSON preserves the exact key casing you enter. Use **lowercase names** (e.g. `"authorization"`, `"content-type"`, `"x-api-key"`) so your value cleanly overrides an incoming header instead of sending duplicates like both `Authorization` and `authorization`.

### Merge & override precedence

| Context | Order (later entries override earlier ones) | Automatically stripped / reserved |
|---|---|---|
| **Single endpoint delivery** | 1. `content-type` (event's or `application/json`) → 2. Incoming event headers → 3. **Endpoint Custom Headers** → 4. `x-hookrelay-delivery-id`, `x-hookrelay-event-id`, `x-hookrelay-attempt` → 5. **Transform Script** output | Hop-by-hop headers (`connection`, `keep-alive`, `proxy-*`, `te`, `trailer`, `transfer-encoding`, `upgrade`, `host`, `content-length`, `expect`) stripped automatically |
| **Batched endpoint delivery** | 1. `content-type: application/json` → 2. **Endpoint Custom Headers** → 3. `x-hookrelay-batch: true`, `x-hookrelay-batch-size` | Transform runs per event inside the batch envelope |
| **Endpoint Test button** | 1. `content-type: application/json` → 2. `x-hookrelay-test: true` → 3. **Endpoint Custom Headers** | — |
| **Cron Job (`http` / `webhook`)** | 1. `content-type: application/json` → 2. `x-hookrelay-cron: <job.name>` → 3. **Job Custom Headers** → 4. Provider signature (for `webhook` jobs) | — |
| **Playground** | 1. `content-type: application/json` → 2. `x-hookrelay-playground: true` → 3. **Playground Custom Headers** (lowercased) → 4. `x-github-event` / `x-shopify-topic` & auto-signature | — |

### Dynamic headers (use a Transform Script instead)

To compute headers from the payload or incoming headers (for example forwarding a tenant ID or stripping a sensitive incoming header), leave static Custom Headers for fixed values and use the endpoint **Transform Script**:

```js
const tenantId = getField('data.object.metadata.tenant_id', 'unknown');
const nextHeaders = {
  ...headers,
  'x-tenant-id': String(tenantId),
  'x-source-provider': source.provider,
  'x-workspace': workspace.slug,
  'x-endpoint-id': endpoint.id,
  'x-orig-ua': request.headers['user-agent'] || 'unknown',
};
delete nextHeaders['x-internal-debug'];
return {
  payload: {
    ...payload,
    _meta: {
      source: source.name,
      workspace: workspace.slug,
      endpoint_id: endpoint.id,
      event_id: event.id,
      attempt: delivery.attempt,
      label: renderTemplate('{{workspace.slug}}/{{source.name}}:{{event.type || "event"}}'),
    },
  },
  headers: nextHeaders,
};
```

### Security note

Endpoint, cron, and playground custom headers are stored as **plain JSON in PostgreSQL** (not encrypted/masked) and returned by the API and in JSON exports/backups (`GET /api/endpoints/export`, `GET /api/backup/export`). Treat backups and admin access accordingly when placing receiver API keys or bearer tokens in Custom Headers.

---

## GET Requests & Query Parameters

- **Incoming `GET` sources (`allow_get`):** Enable **Accept GET requests** on a source to accept `GET /webhook/:source` or `GET /webhook/:workspace/:source` requests. GET is stored the same way as POST: the request body is kept as received (usually empty) and the query string is stored on the event. Sources default to `POST`-only; `GET` events for sources with `allow_get = false` are rejected during drain.
- **Incoming query parameters:** Query strings on `POST` or `GET` `/webhook/:source` are stored with the event and forwarded on the destination URL as received. Transforms can read `query` / `query_string` and change them by returning `query` or `query_string`, or by mutating `query`. If a transform leaves them unchanged, the original query string is appended to the endpoint URL.
- **Outgoing `GET` endpoints (`http_method: "GET"`):** Select **GET (forward query string, no body)** on an endpoint to send HTTP GET with the forwarded query string appended to the target URL. The payload is not sent as a request body. `content-type` and `content-length` headers are stripped. Outgoing URLs are limited to **8,192 characters**. Avoid putting secrets in `GET` query strings because proxies and web servers commonly log URLs.

---

## Portable Data Folders & Backups

`docker-compose.yml` uses **bind mounts** (no named Docker volumes) rooted at `${DATA_DIR:-./data}`:

| Host Path | Container Path | Contents |
|---|---|---|
| `./data/postgres` | `/var/lib/postgresql` | PostgreSQL 19 cluster data (PG 19 requires mounting `/var/lib/postgresql`, **not** `/var/lib/postgresql/data`) |
| `./data/redis` | `/data` | Redis append-only file (`appendonly yes`) |
| `./data/spool` | `/app/spool` | Durable write-ahead disk spool (`pending/`, `rejected/`, `recycle-bin/`, `.tmp/`) — owned by `PUID:PGID`, the same user as Postgres, Redis, ingest, and the workers |
| `./data/wal` | `/app/wal` | Segmented append-only WAL written by the isolated `ingest` service (`wal-*.log`, `wal.checkpoint`, `auth-snapshot.json`, `rejected.log`, `recycle-bin.log`). The API mounts the same directory read-only so `/metrics` can report WAL depth. |

> **Upgrading data written by another uid:** Run `scripts/init-env.sh` (or `scripts/init-env.ps1` on Windows). It records the current user's `PUID`/`PGID` and, on Linux, gives `./data` to that user. If ownership cannot be changed, run `sudo chown -R "$(id -u):$(id -g)" ./data` once before `docker compose up`.

**Backup PostgreSQL (online, consistent):**

```bash
docker compose exec -T postgres pg_dump -U hookrelay -d hookrelay | gzip > backup-$(date +%F).sql.gz
```

**Restore PostgreSQL:**

```bash
gunzip -c backup-2026-12-20.sql.gz | docker compose exec -T postgres psql -U hookrelay -d hookrelay
```

**Cold backup / migrate entire stack to a new machine:**

```bash
docker compose down
tar czf hookrelay-portable-$(date +%F).tar.gz data/ .env hookrelay.config.yml docker-compose.yml
```

Copy the archive to the new host, extract, update `SERVER_BIND_IP` in `.env` if needed, and run `docker compose up -d`.

---

## Multi-Organization, SMTP & Transform Sandbox

See [Multi-Organization Architecture & Common Pool Routing](./multi-organization.md) for the full guide, role matrix, common pool vs. direct routing comparison, collision prevention, and environment variables (`SMTP_*`, `APP_BASE_URL`, `TRANSFORM_SANDBOX_MODE`, `TRANSFORM_VM_POOL_*`, `HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS`).

### Dashboard Navigation Split

HookRelay separates user-facing organization settings from global platform and Site Admin administration:

| Section | URL | Contents | Who Sees It |
|---|---|---|---|
| **Operations → Settings** | `/settings/*` | Organization (name, read-only `domain_id`, members, invitations, pool subscriptions, audit log), Workspaces, Backup & Restore, Account, About | All authenticated users |
| **Administration → Platform Settings** | `/platform/*` | Retry & Backoff, Worker & Circuit, Limits, Kafka Reply, Data Retention, Transform Sandbox, SMTP Email, SSO / OIDC | Site Admin organization (or all users when auth is disabled for runtime/delivery tabs) |
| **Administration → Site Admin** | `/site-admin/*` | Organizations (CRUD, `domain_id`, suspend, impersonate), Common Pool sources & events, Global Users, Global Audit Log | Site Admin organization only |

When testing a non-`main` branch with `docker-compose.yml`, override the build context URL (because `docker-compose.yml` defaults to `#main` on GitHub):

```bash
HOOKRELAY_REPO_URL=https://github.com/krishnact/hookrelay.git#feat/multi-tenant docker compose up -d --build
```

### Migration Scripts (All Data)

Use the bundled migration scripts to export/import PostgreSQL 19, the durable disk spool, and `hookrelay.config.yml` (auto-detects Docker Compose `postgres` or falls back to `DATABASE_URL`):

```bash
# Linux / macOS
sh scripts/export-data.sh                          # creates hookrelay-migration-YYYYMMDD-HHMMSS.tar.gz
sh scripts/import-data.sh hookrelay-migration-*.tar.gz
```

```powershell
# Windows (PowerShell)
.\scripts\export-data.ps1                          # creates hookrelay-migration-YYYYMMDD-HHMMSS.zip
.\scripts\import-data.ps1 -Archive .\hookrelay-migration-*.zip
```

> Copy your `.env` separately over a secure channel — migration archives intentionally exclude `.env`.

### One-Click Config Backup (UI & API)

In **Operations → Settings → Backup & Restore** (or via `/api/backup/export` & `/api/backup/import`), download a portable `hookrelay-backup-YYYY-MM-DD.json` containing all sources, endpoints, routers, hashed auth tokens, settings, and cron jobs.
- Optionally check **Include pending & retrying events** to carry over queued work.
- **Delivered (`success`) events are never exported or imported.**
