<div align="center">

# ∿ hookdash

**Self-hosted webhook gateway with zero-loss disk spooling, PostgreSQL 19,
scalable remote workers, and a real-time dashboard.**

Receive, verify, durably persist, transform, batch, rate-limit, retry, and
monitor webhooks — with built-in Caddy load-balancing health checks and graceful
queue-draining shutdown.

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-19-336791.svg)](https://www.postgresql.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)](https://www.typescriptlang.org/)

[Quick Start](#-install--quick-start) · [Configuration](#-configuration) ·
[Security](#-security-guide) · [Caddy](#-putting-hookdash-behind-caddy) ·
[Dokploy](#-deploying-in-dokploy) ·
[Remote Workers](#-adding-workers-on-remote-machines) · [API](#-api-reference)

</div>

---

## Table of Contents

- [Architecture](#-architecture)
- [Features](#-features)
- [Install & Quick Start](#-install--quick-start)
  - [Option 1: Docker Compose (Recommended)](#option-1-docker-compose-recommended)
  - [Option 2: Standalone Node.js](#option-2-standalone-nodejs)
  - [Portable Data Folders & Backups](#portable-data-folders--backups)
- [Configuration](#-configuration)
  - [`hookdash.config.yml` Reference](#hookdashconfigyml-reference)
  - [Environment Variables Reference](#environment-variables-reference)
  - [CLI Reference](#cli-reference)
- [Security Guide](#-security-guide)
- [Putting hookdash Behind Caddy](#-putting-hookdash-behind-caddy)
  - [Single Instance](#single-instance-caddyfile)
  - [Multi-Instance Load Balancing](#multi-instance-load-balancing-caddyfile)
  - [Zero-Downtime Rolling Deploys & Drain Mode](#zero-downtime-rolling-deploys--drain-mode)
- [Deploying in Dokploy](#-deploying-in-dokploy)
  - [Option A: Docker Compose Stack in Dokploy](#option-a-docker-compose-stack-in-dokploy)
  - [Option B: Separate Services (Managed PG/Redis + App + Worker)](#option-b-separate-services-managed-pgredis--app--worker)
- [Adding Workers on Remote Machines](#-adding-workers-on-remote-machines)
  - [How Multi-Worker Coordination Works](#how-multi-worker-coordination-works)
  - [Step 1: Prepare Primary PostgreSQL & Redis](#step-1-prepare-primary-postgresql--redis)
  - [Step 2: Run Workers on a Remote Machine](#step-2-run-workers-on-a-remote-machine)
  - [Step 3: Verify, Tune Connections & Scale](#step-3-verify-tune-connections--scale)
- [Zero-Loss Disk Spool (WAL)](#-zero-loss-disk-spool-wal)
- [Dashboard](#-dashboard)
- [API Reference](#-api-reference)
- [Webhook Providers](#-webhook-providers)
- [Retry Strategy & Circuit Breaker](#-retry-strategy--circuit-breaker)
- [Troubleshooting](#-troubleshooting)
- [Development](#-development)
- [Roadmap](#-roadmap)
- [Contributing](#-contributing)
- [License](#-license)

---

## 🏗 Architecture

```text
Internet / Webhook Providers (Stripe, GitHub, Twilio, Shopify, Generic)
                                  │
                                  ▼
                  ┌───────────────────────────────┐
                  │   Caddy / Traefik (HTTPS)     │
                  │   Health checks: /readyz      │
                  └───────────────┬───────────────┘
                                  │
                 ┌────────────────┴────────────────┐
                 ▼                                 ▼
   ┌──────────────────────────┐      ┌──────────────────────────┐
   │  hookdash API node 1     │      │  hookdash API node N     │
   │  (Dashboard + Ingestion) │      │  (HOOKDASH_EMBED_WORKER= │
   │  POST /webhook/:source   │      │   false)                 │
   │  fsync + SHA-256 readback│      │                          │
   └────────────┬─────────────┘      └────────────┬─────────────┘
                │                                 │
                ▼                                 ▼
     ./data/spool/pending/             ./data/spool/pending/
      (local WAL per node)              (local WAL per node)
                │                                 │
                └────────────────┬────────────────┘
                                 ▼
                ┌────────────────────────────────┐
                │   PostgreSQL 19 (Primary DB)   │
                │  events, deliveries, settings  │
                │  cron_jobs, worker_heartbeats  │
                │  LISTEN/NOTIFY + SKIP LOCKED   │
                └──────────┬──────────┬──────────┘
                           │          │
        ┌──────────────────┘          └──────────────────┐
        ▼                                                ▼
┌───────────────────┐                          ┌───────────────────┐
│  Redis 7 (opt.)   │                          │  Worker Pods 1..N │
│  Distributed RL   │◄────────────────────────►│  (local or remote)│
│  rate-limiter-flex│                          │  node dist/worker │
└───────────────────┘                          └─────────┬─────────┘
                                                         │
                                                         ▼
                                               Destination Endpoints
```

- **Zero-loss ingestion:** `POST /webhook/:source` writes every event to disk,
  `fsync`s it, atomically promotes it to `pending/`, and reads it back with
  SHA-256 verification **before** returning `202 Accepted`. Even during
  PostgreSQL maintenance or outages, accepted webhooks stay safe on disk and
  replay automatically once PostgreSQL recovers.
- **Scalable delivery:** Workers can run embedded inside `hookdash start`
  (simple single-node setups) or isolated as horizontally scalable pods
  (`hookdash worker` / `node dist/worker.js`) on the same host or remote
  machines, coordinated via PostgreSQL `FOR UPDATE SKIP LOCKED` and
  `LISTEN/NOTIFY`.
- **Distributed rate limiting:** Redis backs per-endpoint and per-source rate
  limits across all workers, with automatic in-memory fallback if Redis is not
  configured or temporarily unreachable.

---

## ✨ Features

- 🪝 **Zero-Loss Webhook Ingestion** — Durable write-ahead disk spool (`fsync` +
  SHA-256 read-back verification) before returning `202 Accepted`
- 🔐 **Multi-Provider Signature Verification** — Built-in HMAC verification for
  Stripe, GitHub, Twilio, Shopify, and Generic HMAC
- 🗄️ **PostgreSQL 19 Storage** — Pure-JS `pg` driver, async connection pooling,
  online `REPACK (CONCURRENTLY)` retention maintenance
- 🚀 **Scalable Isolated Workers** — Run `worker` pods locally or on remote
  machines using `FOR UPDATE SKIP LOCKED`, `LISTEN/NOTIFY`, heartbeats, and
  graceful lock release
- ⚡ **Parallel Event-Driven Delivery** — Configurable concurrency (`1–500`),
  exponential backoff with jitter, and per-endpoint circuit breakers
- 🚦 **Redis-Backed Rate Limiting** — Per-endpoint **and** per-source rate
  limits (e.g. `5` messages per `60` seconds) with automatic memory fallback
- 📦 **Batched Delivery** — Group multiple events into a single HTTP POST by
  `batch_size` and `batch_window_ms`
- 🧪 **Payload Transforms** — Sandboxed JavaScript transform scripts to reshape
  payloads/headers before forwarding (with live preview)
- 🕹️ **Webhook Playground** — Send auto-signed test webhooks from the dashboard
  through the live ingestion pipeline
- ⏰ **Cron Jobs Scheduler** — Schedule `http`, auto-signed `webhook`, and `sql`
  (PostgreSQL automation) jobs with run history
- 🩺 **Caddy Health Checks & Drain Mode** — `/healthz`, `/readyz`,
  `/api/health`, UI + API drain toggle (`503` + `Retry-After: 5`), and graceful
  queue-draining shutdown
- 📊 **Real-Time Dashboard & Diagnostics** — 5s batched SSE stream (with
  Pause/Resume), event replay, curl export on failed endpoint tests, worker pod
  heartbeats, and queue blocker diagnostics
- 📈 **Prometheus Metrics** — Exposition endpoint at `/metrics`

---

## 🚀 Install & Quick Start

### Option 1: Docker Compose (Recommended)

Runs **PostgreSQL 19**, **Redis 7**, the **hookdash API/dashboard**
(`HOOKDASH_EMBED_WORKER=false`), and **2 scalable worker pods** using portable
local folders under `./data/`.

#### 1. Clone the repository

```bash
git clone https://github.com/krishnact/hookdash.git
cd hookdash
```

#### 2. Generate `.env` with secure random secrets

**Linux / macOS:**

```bash
sh scripts/init-env.sh
```

**Windows (PowerShell):**

```powershell
.\scripts\init-env.ps1
```

This creates `.env` from `.env.example` (replacing every `GENERATE_SECRET` with
a 32-byte random hex secret, `chmod 600` on Unix) and creates `./data/postgres`,
`./data/redis`, and `./data/spool`.

#### 3. Set `SERVER_BIND_IP` in `.env`

`docker-compose.yml` binds port `9090` **only** to `127.0.0.1` and
`SERVER_BIND_IP` (so you never accidentally expose hookdash on all interfaces):

```env
# Use your LAN, VPN, or Tailscale IP (do NOT use 127.0.0.1 or 0.0.0.0)
SERVER_BIND_IP=100.64.0.10
```

> If you only want localhost access behind a reverse proxy on the same host, see
> the [Dokploy](#option-a-docker-compose-stack-in-dokploy) or
> [Caddy](#-putting-hookdash-behind-caddy) port guidance below.

#### 4. Create `hookdash.config.yml`

> **Important:** Create `hookdash.config.yml` as a **file** before running
> `docker compose up`, otherwise Docker will create an empty directory at
> `./hookdash.config.yml`.

```bash
cat <<'EOF' > hookdash.config.yml
server:
  port: 9090
  host: 0.0.0.0

database:
  url: ${DATABASE_URL}
  pool_size: 20

delivery:
  poll_interval: 1000
  concurrency: 25
  default_timeout: 30000
  default_max_retries: 8
  retry_base_delay_ms: 1000
  retry_max_delay_ms: 3600000
  retry_jitter_factor: 0.25
  retry_backoff_multiplier: 2
  circuit_failure_threshold: 5
  circuit_cooldown_ms: 60000

redis:
  url: ${REDIS_URL}
  key_prefix: hookdash:rl

retention:
  enabled: true
  retention_days: 30
  keep_dead_letter: true
  cleanup_interval_minutes: 60
  batch_size: 500

sources: []
EOF
```

You can create all sources and endpoints in the Web Dashboard without editing
YAML.

#### 5. Start the stack

```bash
docker compose up -d
```

Check health and logs:

```bash
docker compose ps
curl http://127.0.0.1:9090/readyz
docker compose logs -f hookdash worker
```

Open the dashboard at `http://127.0.0.1:9090` (sign in with `HOOKDASH_USERNAME`
/ `HOOKDASH_PASSWORD` from `.env`).

#### 6. Send a test webhook

Create a source named `my-service` in the dashboard (or via API), then send a
test event:

```bash
curl -X POST http://127.0.0.1:9090/webhook/my-service \
  -H "Content-Type: application/json" \
  -d '{"event": "test.event", "data": {"hello": "world"}}'
```

You should receive HTTP `202 Accepted` with `event_id`, `spooled: true`, and
`sha256`.

---

### Option 2: Standalone Node.js

Requires **Node.js ≥ 18** (Node 20 LTS / 24 LTS recommended), **PostgreSQL 19**
(running locally or remotely), and optionally **Redis 7+**.

```bash
git clone https://github.com/krishnact/hookdash.git
cd hookdash

npm ci
npm run build:server
npm --prefix dashboard ci
npm --prefix dashboard run build

# Create starter hookdash.config.yml
node dist/index.js init
```

Set environment variables (or export them in your process manager):

```bash
export DATABASE_URL="postgres://hookdash:your-strong-password@127.0.0.1:5432/hookdash"
export REDIS_URL="redis://127.0.0.1:6379"          # optional
export SPOOL_DIR="./data/spool"                    # default: ./data/spool
export HOOKDASH_USERNAME="admin"                   # optional (must set both user & pass)
export HOOKDASH_PASSWORD="your-strong-password"
```

Start with embedded delivery worker:

```bash
node dist/index.js start
```

Or run API/dashboard and worker as separate processes:

```bash
# Terminal 1: API + Dashboard + Disk Spool
node dist/index.js start --no-worker

# Terminal 2: Outgoing delivery worker
node dist/index.js worker --health-port 9091
# (or: WORKER_HEALTH_PORT=9091 node dist/worker.js)
```

---

### Portable Data Folders & Backups

`docker-compose.yml` uses **bind mounts** (no named Docker volumes) rooted at
`${DATA_DIR:-./data}`:

| Host Path         | Container Path        | Contents                                                                                                       |
| ----------------- | --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `./data/postgres` | `/var/lib/postgresql` | PostgreSQL 19 cluster data (PG 19 requires mounting `/var/lib/postgresql`, **not** `/var/lib/postgresql/data`) |
| `./data/redis`    | `/data`               | Redis append-only file (`appendonly yes`)                                                                      |
| `./data/spool`    | `/app/spool`          | Durable write-ahead disk spool (`pending/`, `rejected/`, `.tmp/`)                                              |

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

Copy the archive to the new host, extract, update `SERVER_BIND_IP` in `.env` if
needed, and run `docker compose up -d`.

---

## 📋 Configuration

Configuration precedence (highest to lowest):

1. **CLI flags** (`--port`, `--host`, `--db`, `--config`)
2. **YAML config file** (`--config`, `./hookdash.config.yml`,
   `./hookdash.config.yaml`, or `./.hookdash.yml`)
3. **Environment fallbacks** (`DATABASE_URL`, `REDIS_URL`)
4. **Built-in schema defaults**

Strings in YAML support `${ENV_VAR}` interpolation.

### `hookdash.config.yml` Reference

```yaml
server:
  port: 9090 # default: 9090
  host: 0.0.0.0 # default: 0.0.0.0

database:
  url: ${DATABASE_URL} # default: postgres://hookdash:hookdash@localhost:5432/hookdash
  pool_size: 20 # pg pool max connections per process (1-200, default: 20)

delivery:
  poll_interval: 1000 # fallback poll interval in ms (100-60000, default: 1000)
  concurrency: 25 # max parallel in-flight deliveries per worker (1-500, default: 25)
  default_timeout: 30000 # HTTP request timeout in ms (1000-120000, default: 30000)
  default_max_retries: 8 # retries before dead-letter (0-50, default: 8)
  retry_base_delay_ms: 1000 # backoff base delay in ms (100-3600000, default: 1000)
  retry_max_delay_ms: 3600000 # backoff max cap in ms (100-86400000, default: 3600000)
  retry_jitter_factor: 0.25 # random jitter 0-1 (default: 0.25)
  retry_backoff_multiplier: 2 # exponential multiplier 1-10 (default: 2)
  circuit_failure_threshold: 5 # consecutive failures to open circuit (1-100, default: 5)
  circuit_cooldown_ms: 60000 # open circuit cooldown in ms (1000-3600000, default: 60000)

# Optional Redis for distributed rate limiting (falls back to memory if unreachable)
redis:
  url: ${REDIS_URL}
  key_prefix: hookdash:rl # default: hookdash:rl

# Automatic PostgreSQL event retention cleanup
retention:
  enabled: true # default: true
  retention_days: 30 # 1-3650, default: 30
  keep_dead_letter: true # preserve events with dead-letter deliveries (default: true)
  cleanup_interval_minutes: 60 # 5-1440, default: 60
  batch_size: 500 # 50-5000, default: 500

# Optional seeded sources (can also be managed completely in the Dashboard UI)
sources:
  - name: stripe # lowercase alphanumeric + hyphens only
    provider: stripe # stripe | github | twilio | shopify | generic
    signing_secret: ${STRIPE_WEBHOOK_SECRET}
    rate_limit:
      count: 100 # max incoming events per window (1-100000)
      window_sec: 60 # window duration in seconds (1-86400)
    endpoints:
      - url: https://api.example.com/webhooks/stripe
        events: ["payment_intent.*", "charge.*"]
        headers:
          X-Custom-Source: hookdash
        timeout_ms: 15000
        max_retries: 8
        rate_limit:
          count: 5 # max outbound deliveries per window
          window_sec: 60
        batch:
          size: 10 # 2-500 events per batched POST
          window_ms: 2000 # 100-300000 ms max wait before flushing partial batch
        transform: |
          return {
            payload: { type: event_type, id: payload.id, amount: payload.data?.object?.amount },
            headers: { ...headers, 'x-transformed': 'true' }
          };
```

> **Note:** Retry, delivery, and retention settings edited in the Dashboard
> (**Settings** tab) are persisted in PostgreSQL (`settings` table) and override
> YAML defaults at runtime without restarting.

### Environment Variables Reference

| Variable                    | Default                                                | Description                                                                                                                    |
| --------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `SERVER_BIND_IP`            | _(required in Compose)_                                | Specific host IP (LAN/VPN/Tailscale) to publish port `9090` alongside `127.0.0.1`. Do **not** set to `127.0.0.1` or `0.0.0.0`. |
| `HOOKDASH_PORT`             | `9090`                                                 | Host port mapped to container port `9090` in `docker-compose.yml`.                                                             |
| `HOOKDASH_REPO_URL`         | `https://github.com/krishnact/hookdash.git#main`       | Git URL/branch used by Docker Compose to build the image.                                                                      |
| `HOOKDASH_USERNAME`         | _(unset)_                                              | Dashboard & API HTTP Basic Auth username. Must be paired with `HOOKDASH_PASSWORD`.                                             |
| `HOOKDASH_PASSWORD`         | _(unset)_                                              | Dashboard & API HTTP Basic Auth password. Leave **both** blank to disable auth.                                                |
| `HOOKDASH_METRICS_PUBLIC`   | `false`                                                | Set to `true` to allow unauthenticated scraping of `GET /metrics` when Basic Auth is enabled.                                  |
| `HOOKDASH_EMBED_WORKER`     | `true` (`false` in Compose)                            | Set to `false` on API nodes when running separate `hookdash worker` pods.                                                      |
| `DATABASE_URL`              | `postgres://hookdash:hookdash@localhost:5432/hookdash` | PostgreSQL 19 connection string.                                                                                               |
| `POSTGRES_USER`             | `hookdash`                                             | PostgreSQL container user (`docker-compose.yml`).                                                                              |
| `POSTGRES_PASSWORD`         | `hookdash`                                             | PostgreSQL container password (`docker-compose.yml`).                                                                          |
| `POSTGRES_DB`               | `hookdash`                                             | PostgreSQL container database name (`docker-compose.yml`).                                                                     |
| `REDIS_URL`                 | _(unset)_                                              | Optional Redis URL (e.g. `redis://redis:6379` or `rediss://...`).                                                              |
| `DATA_DIR`                  | `./data`                                               | Base local folder for `postgres/`, `redis/`, and `spool/` bind mounts.                                                         |
| `SPOOL_DIR`                 | `./data/spool` (`/app/spool` in Compose)               | Directory for durable write-ahead disk spool.                                                                                  |
| `WORKER_REPLICAS`           | `2`                                                    | Default replica count for the `worker` service in `docker-compose.yml`.                                                        |
| `WORKER_HEALTH_PORT`        | `0` (`9091` in Compose)                                | Optional HTTP health probe port for standalone workers (`/health`, `/ready`).                                                  |
| `SHUTDOWN_PRE_STOP_MS`      | `0`                                                    | Delay (ms) after marking `/readyz` as `503` before closing HTTP sockets (use `3000` behind Caddy).                             |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `30000`                                                | Max time (ms) during `SIGTERM`/`SIGINT` to drain the disk spool and outgoing delivery queue.                                   |

### CLI Reference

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

# Create starter hookdash.config.yml in current directory
hookdash init
```

---

## 🔒 Security Guide

hookdash is built for self-hosting where webhook ingestion must be reachable by
external providers while the dashboard, database, and workers stay locked down.

### 1. Enable Web UI & API Authentication

Always set **both** `HOOKDASH_USERNAME` and `HOOKDASH_PASSWORD` in production
(the server refuses to start if only one is set):

```env
HOOKDASH_USERNAME=admin
HOOKDASH_PASSWORD=<strong-random-64-char-secret>
```

When enabled, HTTP Basic Auth protects the Dashboard and **all** `/api/*`
endpoints (including `/api/system/drain`, `/api/system/resume`,
`/api/cron-jobs`, `/api/settings/*`, and `/api/diagnostics`).

**Routes that remain public by design:**

- `POST /webhook/:source` — protected by provider HMAC signature verification
- `GET` / `HEAD` `/healthz`, `/readyz`, `/api/health` — for Caddy / Docker /
  Kubernetes health probes
- `OPTIONS *` — CORS preflight requests
- `GET` / `HEAD` `/metrics` — **only** if `HOOKDASH_METRICS_PUBLIC=true`
  (otherwise requires Basic Auth)

### 2. Restrict Exposure (Separate Public Ingestion vs Private Admin)

Best practice is to expose **only** `/webhook/*` to the public internet and keep
the dashboard, `/api/*`, `/api/system/*`, and `/metrics` restricted to your VPN
(Tailscale / WireGuard), office IP allowlist, or SSH tunnel.

See the [Caddy example](#single-instance-caddyfile) below for ready-to-use
path-level splitting.

### 3. Always Configure Signing Secrets

Never leave `signing_secret` empty on public-facing sources. Generate unique
secrets per source (`openssl rand -hex 32`) and configure the matching secret in
Stripe, GitHub, Twilio, Shopify, or your sender. Requests with invalid
signatures are rejected before entering PostgreSQL (and moved to
`SPOOL_DIR/rejected/`).

### 4. Protect Secrets & `.env`

- Keep `.env` out of Git (already listed in `.gitignore`).
- On Linux/macOS, enforce `chmod 600 .env` (`scripts/init-env.sh` does this
  automatically).
- Use `${ENV_VAR}` references inside `hookdash.config.yml` rather than
  hardcoding secrets.

### 5. Secure PostgreSQL & Redis for Remote Workers

**Never expose port `5432` (PostgreSQL) or `6379` (Redis) to `0.0.0.0` on the
public internet.**

When connecting remote workers:

- Run them over a private network (**Tailscale**, **WireGuard**, or a private
  cloud VPC/VLAN).
- Bind PostgreSQL and Redis only to the private/VPN interface IP.
- Restrict inbound `5432` / `6379` via firewall (`ufw` / security groups)
  strictly to known worker IPs.
- Enable **TLS** on PostgreSQL (`?sslmode=require` or `verify-full`) and Redis
  (`rediss://` + `requirepass` password).
- Rotate `POSTGRES_PASSWORD` and set a strong Redis password (`--requirepass` +
  ACLs).

### 6. Treat Cron Jobs (`sql` type) as Privileged Access

Cron jobs of type `sql` execute SQL statements directly against PostgreSQL.
Because of this:

- Keep Basic Auth enabled with a strong password.
- Restrict dashboard access to trusted operators on a private network/VPN.
- Do not expose `/api/cron-jobs` publicly.

### 7. Protect Prometheus Metrics

Leave `HOOKDASH_METRICS_PUBLIC=false` (default). Configure Prometheus to either
scrape via Basic Auth (`basic_auth:` block) or scrape over your private/internal
Docker network.

### 8. Understand Network Binding (`SERVER_BIND_IP`)

In `docker-compose.yml`, hookdash publishes:

```yaml
ports:
  - "127.0.0.1:${HOOKDASH_PORT:-9090}:9090"
  - "${SERVER_BIND_IP}:${HOOKDASH_PORT:-9090}:9090"
```

This prevents accidentally binding `0.0.0.0:9090` on a public VPS. Set
`SERVER_BIND_IP` to your VPN/LAN IP (e.g., Tailscale `100.x.y.z`), and put Caddy
or Traefik in front for HTTPS.

---

## 🌐 Putting hookdash Behind Caddy

Caddy handles automatic HTTPS (Let's Encrypt / ZeroSSL), HTTP/2, SSE streaming,
and active/passive load balancing out of the box.

> **Important for SSE (`/api/stream`):** Set `flush_interval -1` on
> `reverse_proxy` so Caddy does not buffer Server-Sent Events.

### Single-Instance Caddyfile

```caddyfile
hooks.example.com {
    # Security headers
    header {
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "strict-origin-when-cross-origin"
        -Server
    }

    # Public webhook ingestion endpoint (limit body size to match Fastify 10MB limit)
    request_body {
        max_size 10MB
    }

    reverse_proxy 127.0.0.1:9090 {
        flush_interval -1
        health_uri /readyz
        health_interval 5s
        health_timeout 2s
    }
}
```

#### Optional: Expose ONLY `/webhook/*` publicly, restrict Dashboard/API to VPN/LAN

```caddyfile
hooks.example.com {
    # Always allow webhook providers
    handle /webhook/* {
        reverse_proxy 127.0.0.1:9090 {
            health_uri /readyz
            health_interval 5s
        }
    }

    # Allow health probes internally / from uptime monitors if desired
    handle /healthz {
        reverse_proxy 127.0.0.1:9090
    }
    handle /readyz {
        reverse_proxy 127.0.0.1:9090
    }

    # Restrict dashboard, /api/*, /metrics to private IPs / Tailscale / office IP
    handle {
        @blocked not remote_ip 127.0.0.1/32 10.0.0.0/8 100.64.0.0/10 192.168.0.0/16
        respond @blocked "Forbidden" 403

        reverse_proxy 127.0.0.1:9090 {
            flush_interval -1
        }
    }
}
```

### Multi-Instance Load Balancing Caddyfile

When running multiple `hookdash` API/ingestion nodes pointing at the **same
PostgreSQL 19 and Redis**:

- Each API node keeps its **own local `SPOOL_DIR`** disk volume (do **not**
  share a spool directory across containers/hosts over NFS).
- Run delivery workers separately (`HOOKDASH_EMBED_WORKER=false` on API nodes).
- Set `SHUTDOWN_PRE_STOP_MS=3000` (at least half of `health_interval`, or one
  interval) so Caddy notices `503` before a shutting-down node closes its
  socket.

```caddyfile
hooks.example.com {
    reverse_proxy hookdash-1:9090 hookdash-2:9090 hookdash-3:9090 {
        # Active health checks (public, no auth required)
        health_uri /readyz
        health_interval 5s
        health_timeout 2s
        health_status 200

        # Passive health checks & transparent failover
        fail_duration 15s
        max_fails 2
        lb_policy round_robin
        lb_try_duration 5s
        lb_try_interval 250ms

        # Keep SSE (/api/stream) unbuffered
        flush_interval -1
    }
}
```

### Zero-Downtime Rolling Deploys & Drain Mode

You can manually take any node out of rotation from the Dashboard (**Diagnostics
→ Load Balancer & Traffic Control → Take Down (Drain)**) or via API:

```bash
# 1. Mark node 1 DOWN (immediately returns 503 on /readyz, /api/health, and /webhook/:source)
curl -u "$HOOKDASH_USERNAME:$HOOKDASH_PASSWORD" \
  -X POST http://hookdash-1:9090/api/system/drain \
  -H "Content-Type: application/json" \
  -d '{"reason":"rolling upgrade"}'

# 2. Check status until spool pending files and in-flight count reach 0
curl -u "$HOOKDASH_USERNAME:$HOOKDASH_PASSWORD" \
  http://hookdash-1:9090/api/system/status

# 3. Restart / upgrade node 1 (graceful SIGTERM waits for spool & queue drain)
docker compose up -d --no-deps hookdash

# 4. If bringing the same running instance back without restarting:
curl -u "$HOOKDASH_USERNAME:$HOOKDASH_PASSWORD" \
  -X POST http://hookdash-1:9090/api/system/resume
```

What happens on `SIGTERM` / `SIGINT`:

1. Node flips to `shutting_down` → `/readyz` & `/api/health` immediately return
   `503` (`/healthz` stays `200` so orchestrators don't kill it early).
2. Waits `SHUTDOWN_PRE_STOP_MS` so Caddy stops routing new requests.
3. Stops cron/retention schedulers and closes the HTTP listener (idle keep-alive
   sockets closed).
4. Drains all pending local **disk spool** files into PostgreSQL.
5. Embedded worker drains in-flight requests + due queued deliveries; standalone
   worker pods stop claiming new rows, drain in-flight work, and release any
   remaining locks on timeout so sibling pods pick them up right away (bounded
   by `SHUTDOWN_DRAIN_TIMEOUT_MS`).
6. `docker-compose.yml` sets `stop_grace_period: 60s` so Docker waits for the
   drain before sending `SIGKILL`.

---

## 🚢 Deploying in Dokploy

[Dokploy](https://dokploy.com) manages Docker Compose stacks, standalone
Dockerfile apps, PostgreSQL, Redis, and Traefik HTTPS routing automatically.

### Option A: Docker Compose Stack in Dokploy

> **Important Dokploy port note:** The default `docker-compose.yml` binds host
> ports using `${SERVER_BIND_IP}:9090:9090` for bare-metal security. Inside
> Dokploy, Traefik routes traffic directly over Docker's internal network to
> container port `9090` — so you should **omit the `ports:` section** (or use
> the Dokploy-ready compose snippet below).

1. **Create a Project** in Dokploy → **Create Service** → **Compose**.
2. Set **Provider** to **Git** (or **Raw** if pasting directly):
   - Repository: `https://github.com/krishnact/hookdash.git`
   - Branch: `main`
   - If using **Raw**, paste this Dokploy-friendly Compose definition (Traefik
     handles ingress, no host port conflicts):

```yaml
services:
  postgres:
    image: postgres:19
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-hookdash}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB:-hookdash}
    volumes:
      - ../files/data/postgres:/var/lib/postgresql
    healthcheck:
      test: [
        "CMD-SHELL",
        "pg_isready -U $${POSTGRES_USER:-hookdash} -d $${POSTGRES_DB:-hookdash}",
      ]
      interval: 5s
      timeout: 5s
      retries: 10
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - ../files/data/redis:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5
    restart: unless-stopped

  hookdash:
    build:
      context: https://github.com/krishnact/hookdash.git#main
      dockerfile: Dockerfile
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-hookdash}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-hookdash}
      REDIS_URL: redis://redis:6379
      HOOKDASH_EMBED_WORKER: "false"
      SPOOL_DIR: /app/spool
      HOOKDASH_USERNAME: ${HOOKDASH_USERNAME:-admin}
      HOOKDASH_PASSWORD: ${HOOKDASH_PASSWORD:?Set HOOKDASH_PASSWORD}
      HOOKDASH_METRICS_PUBLIC: "false"
      SHUTDOWN_PRE_STOP_MS: "3000"
      SHUTDOWN_DRAIN_TIMEOUT_MS: "30000"
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    volumes:
      - ../files/data/spool:/app/spool
    healthcheck:
      test: [
        "CMD-SHELL",
        "wget -qO- http://127.0.0.1:9090/readyz >/dev/null || exit 1",
      ]
      interval: 10s
      timeout: 3s
      retries: 5
      start_period: 15s
    stop_grace_period: 60s
    restart: unless-stopped

  worker:
    build:
      context: https://github.com/krishnact/hookdash.git#main
      dockerfile: Dockerfile
    command: ["node", "dist/worker.js"]
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-hookdash}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-hookdash}
      REDIS_URL: redis://redis:6379
      WORKER_HEALTH_PORT: "9091"
      SHUTDOWN_DRAIN_TIMEOUT_MS: "30000"
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    deploy:
      replicas: ${WORKER_REPLICAS:-2}
    stop_grace_period: 60s
    restart: unless-stopped
```

3. **Environment tab** in Dokploy — set your generated secrets:
   ```env
   POSTGRES_USER=hookdash
   POSTGRES_PASSWORD=<generate-64-char-hex>
   POSTGRES_DB=hookdash
   HOOKDASH_USERNAME=admin
   HOOKDASH_PASSWORD=<generate-64-char-hex>
   WORKER_REPLICAS=2
   ```
   > **Tip:** Generate secrets with `openssl rand -hex 32`. You don't need
   > `hookdash.config.yml` — manage sources, endpoints, retry policy, retention,
   > and cron jobs directly in the Web UI.

4. **Domains tab** in Dokploy:
   - Click **Add Domain**
   - **Service Name:** `hookdash`
   - **Host:** `hooks.example.com`
   - **Container Port:** `9090`
   - **HTTPS:** Enabled (`Let's Encrypt`)
   - Note: `postgres`, `redis`, and `worker` do **not** get public domains.

5. **Optional `hookdash.config.yml` mount:** If you want YAML-seeded config, go
   to **Advanced → Mounts → File Mount**, set file path to
   `/app/hookdash.config.yml`, and paste your YAML content.

6. Click **Deploy**. After it starts, verify:
   - `https://hooks.example.com/healthz` → `200 {"status":"alive"...}`
   - `https://hooks.example.com/readyz` → `200 {"status":"ok","ready":true...}`
   - `https://hooks.example.com` → prompts for Basic Auth, opens Dashboard
   - **Diagnostics → Active Worker Pods** → shows your 2 worker replicas online

### Option B: Separate Services (Managed PG/Redis + App + Worker)

Use this layout if you want independent deploys, separate scaling sliders, or
Dokploy-managed database backups:

1. **Create PostgreSQL service** (prefer image `postgres:19`) and copy its
   **Internal Connection URL**.
2. **Create Redis service** and copy its **Internal Connection URL**.
3. **Create hookdash API Application**:
   - **Source:** GitHub → `krishnact/hookdash`, branch `main`
   - **Build Type:** `Dockerfile` (path: `Dockerfile`)
   - **Environment:**
     ```env
     DATABASE_URL=<internal-postgres-url>
     REDIS_URL=<internal-redis-url>
     HOOKDASH_EMBED_WORKER=false
     SPOOL_DIR=/app/spool
     HOOKDASH_USERNAME=admin
     HOOKDASH_PASSWORD=<strong-password>
     SHUTDOWN_PRE_STOP_MS=3000
     SHUTDOWN_DRAIN_TIMEOUT_MS=30000
     ```
   - **Mounts:** Add a Bind/Volume mount at `/app/spool` so spooled webhooks
     survive container redeploys!
   - **Domains:** Add `hooks.example.com` → port `9090` → HTTPS On.
   - **Deploy** the API app.
4. **Create hookdash Worker Application** (for scalable delivery pods):
   - **Source:** Same repo (`krishnact/hookdash`, branch `main`)
   - **Build Type:** `Dockerfile`
   - **Start Command:** `node dist/worker.js`
   - **Environment:**
     ```env
     DATABASE_URL=<internal-postgres-url>
     REDIS_URL=<internal-redis-url>
     WORKER_HEALTH_PORT=9091
     SHUTDOWN_DRAIN_TIMEOUT_MS=30000
     ```
   - **Domains:** None (internal only).
   - **Scale:** In Dokploy, set replicas to `2`, `5`, or whatever throughput you
     need.

> **Multiple API replicas in Dokploy?** Each API replica must have its **own**
> local `/app/spool` mount (never share one spool folder across replicas).

---

## 🧩 Adding Workers on Remote Machines

You can add outgoing webhook delivery workers on **any** extra VPS, bare-metal
box, or office server — no shared filesystem required. Remote workers only need
network access to **PostgreSQL 19** (and optionally **Redis**) on the primary
server.

### How Multi-Worker Coordination Works

- **Safe concurrent claiming:** Every worker uses
  `SELECT ... FOR UPDATE SKIP LOCKED` to atomically claim due deliveries
  (`locked_by`, `locked_at`). Two workers never send the same webhook twice
  concurrently.
- **Instant wake-up:** When an API node finishes draining an event into
  PostgreSQL, it emits `pg_notify('hookdash_queue_wake', ...)`. All connected
  local and remote workers wake up immediately (`poll_interval` is just a
  fallback).
- **Live settings sync:** Updating retry/concurrency settings in the Dashboard
  emits `pg_notify('hookdash_settings_updated', ...)` so remote workers reload
  automatically.
- **Shared rate limits:** With `REDIS_URL` pointing at the primary Redis
  instance, per-endpoint rate limits (e.g. `5 / 60s`) are enforced **globally
  across all machines**.
- **Heartbeats & crash recovery:** Each worker upserts a row in
  `worker_heartbeats` every 10 seconds (visible in **Diagnostics → Active Worker
  Pods**). On graceful `SIGTERM`, workers drain in-flight requests and
  immediately release any remaining locks; if a remote machine dies abruptly,
  locks older than 5 minutes are automatically reclaimed by healthy workers.

### Step 1: Prepare Primary PostgreSQL & Redis

Connect machines over a private overlay network (**Tailscale** or **WireGuard**
strongly recommended) or private VPC.

Example assuming primary server's private/Tailscale IP is `100.64.0.10`:

1. **Expose PG & Redis on the private IP only** (never `0.0.0.0` on a public
   IP!). In the primary `docker-compose.yml`, add under `postgres:` and
   `redis:`:
   ```yaml
   postgres:
     ports:
       - "100.64.0.10:5432:5432"

   redis:
     command: [
       "redis-server",
       "--appendonly",
       "yes",
       "--requirepass",
       "${REDIS_PASSWORD}",
     ]
     ports:
       - "100.64.0.10:6379:6379"
   ```
2. **Firewall the primary server** to allow `5432` and `6379` **only** from your
   VPN interface / remote worker IPs:
   ```bash
   sudo ufw allow in on tailscale0 to any port 5432 proto tcp
   sudo ufw allow in on tailscale0 to any port 6379 proto tcp
   ```
3. **Create a strong password** and (recommended for non-VPN networks) enable
   TLS (`sslmode=require` for PG, `rediss://` for Redis).

### Step 2: Run Workers on a Remote Machine

Pick whichever runtime matches your remote host:

#### Method A: Docker Compose on Remote Machine (Recommended)

Create `docker-compose.worker.yml` and `.env.worker` on the remote machine:

```env
# .env.worker
DATABASE_URL=postgres://hookdash:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookdash
REDIS_URL=redis://:<REDIS_PASSWORD>@100.64.0.10:6379
WORKER_REPLICAS=3
SHUTDOWN_DRAIN_TIMEOUT_MS=30000
```

```yaml
# docker-compose.worker.yml
services:
  worker:
    build:
      context: https://github.com/krishnact/hookdash.git#main
      dockerfile: Dockerfile
    command: ["node", "dist/worker.js"]
    env_file:
      - .env.worker
    environment:
      WORKER_HEALTH_PORT: "9091"
    deploy:
      replicas: ${WORKER_REPLICAS:-2}
    stop_grace_period: 60s
    restart: unless-stopped
```

Start and scale:

```bash
docker compose -f docker-compose.worker.yml up -d
# Scale later:
docker compose -f docker-compose.worker.yml up -d --scale worker=5
```

#### Method B: Single Docker Container

```bash
docker build -t hookdash https://github.com/krishnact/hookdash.git#main

docker run -d \
  --name hookdash-worker-eu1 \
  --restart unless-stopped \
  --stop-timeout 60 \
  -e DATABASE_URL="postgres://hookdash:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookdash" \
  -e REDIS_URL="redis://:<REDIS_PASSWORD>@100.64.0.10:6379" \
  -e WORKER_HEALTH_PORT="9091" \
  -e SHUTDOWN_DRAIN_TIMEOUT_MS="30000" \
  hookdash node dist/worker.js --id worker-eu1
```

#### Method C: Standalone Node.js + `systemd`

On the remote Linux machine:

```bash
git clone https://github.com/krishnact/hookdash.git /opt/hookdash
cd /opt/hookdash
npm ci
npm run build:server
```

Create `/etc/hookdash-worker.env` (`chmod 600`):

```env
DATABASE_URL=postgres://hookdash:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookdash
REDIS_URL=redis://:<REDIS_PASSWORD>@100.64.0.10:6379
WORKER_HEALTH_PORT=9091
SHUTDOWN_DRAIN_TIMEOUT_MS=30000
```

Create `/etc/systemd/system/hookdash-worker.service`:

```ini
[Unit]
Description=hookdash remote delivery worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/hookdash
EnvironmentFile=/etc/hookdash-worker.env
ExecStart=/usr/bin/node dist/worker.js --id worker-remote-1
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now hookdash-worker
sudo systemctl status hookdash-worker
```

### Step 3: Verify, Tune Connections & Scale

1. **Verify registration:** Open the Dashboard → **Diagnostics** → **Active
   Worker Pods**. You should see every remote worker's `worker_id`, `hostname`,
   `pid`, `in_flight_count / concurrency`, `completed`, `errors`, and live
   heartbeat.
2. **Check worker health probe** (locally or over VPN):
   ```bash
   curl http://127.0.0.1:9091/health   # liveness (200)
   curl http://127.0.0.1:9091/ready    # readiness (200 normally, 503 while draining)
   ```
3. **Budget PostgreSQL connections!** Each worker process opens a `pg.Pool`
   (`database.pool_size`, default `20`) plus `1` dedicated `LISTEN/NOTIFY`
   connection.
   - Example: `2 API nodes + 8 remote workers = 10 processes`. At
     `pool_size: 20`, max connections can reach `~210` — higher than
     PostgreSQL's default `max_connections = 100`.
   - Either lower `database.pool_size` in `hookdash.config.yml` (e.g. `10` per
     worker) **or** raise PostgreSQL `max_connections` (e.g.
     `command: ["postgres", "-c", "max_connections=300"]`) **or** use PgBouncer
     in transaction mode (note: `LISTEN/NOTIFY` needs direct or session-mode
     connection).
4. **Remote worker removal:** Just send `SIGTERM` (`docker stop` /
   `systemctl stop`). The worker flips `/ready` to `503`, stops claiming new
   deliveries, finishes in-flight requests, deletes its heartbeat row, and
   releases any remaining locks on timeout.

---

## 💾 Zero-Loss Disk Spool (WAL)

Every incoming `POST /webhook/:source` request follows a strict durability
contract:

1. Written to `SPOOL_DIR/.tmp/<timestamp>-<seq>-<eventId>.spool` and flushed
   with `fsync`.
2. Atomically renamed into `SPOOL_DIR/pending/`.
3. **Read back from disk** and verified against its **SHA-256 checksum**
   **before** returning `202 Accepted`.

A background drainer replays `pending/` files into PostgreSQL 19 in FIFO order
(idempotently via `ON CONFLICT (id) DO NOTHING`).

- If PostgreSQL is down for upgrades or restarts, incoming webhooks remain
  safely buffered on disk (`Diagnostics → Durable Disk Spool (WAL)`) and
  automatically drain once PostgreSQL returns.
- Invalid signatures, unknown/disabled sources, rate-limited events, or
  corrupted files are moved into `SPOOL_DIR/rejected/` so they never block valid
  events.
- On graceful shutdown, `hookdash` stops accepting new HTTP connections and
  drains `pending/` files into PostgreSQL before exiting.

---

## 📊 Dashboard

Open `http://localhost:9090` to access:

- **Events** — Live searchable/filterable feed (batched every 5s via SSE, with
  **Pause/Resume** and manual **Refresh**)
- **Event Detail** — Inspect full payload, headers, signature validity, and
  delivery timeline with one-click **Replay**
- **Sources** — Create/edit/delete sources, signing secrets, and per-source rate
  limits (no YAML editing required)
- **Endpoints** — Manage forwarding URLs, event filters, custom headers, circuit
  state, Redis rate limits, batching, sandboxed payload transforms (with live
  preview), and **Test Endpoint** (with response body + copyable `curl` on
  failure)
- **Playground** — Send auto-signed test webhooks for any provider through the
  live ingestion pipeline
- **Cron Jobs** — Schedule `http`, internal auto-signed `webhook`, and
  PostgreSQL `sql` jobs with live cron validation and run logs
- **Diagnostics** — Load balancer traffic control (**Take Down / Drain** &
  **Bring Back Up**, copyable `/readyz`/`/healthz`/`/api/health`), worker
  health, **Active Worker Pods**, **Durable Disk Spool (WAL)** status, queue
  blocker breakdown, reset circuit, wake worker, release deferred timers, and
  in-flight requests
- **Analytics** — 24-hour ingestion volume, top sources, and top event types
- **Settings** — Tabbed UI with inline `?` help tooltips for retry/backoff
  policy, worker concurrency, circuit breaker thresholds, and PostgreSQL
  retention cleanup (with online `REPACK (CONCURRENTLY)` / `VACUUM ANALYZE`)

---

## 📡 API Reference

All `/api/*` routes require HTTP Basic Auth when `HOOKDASH_USERNAME` &
`HOOKDASH_PASSWORD` are set (except `GET /api/health`).

### Webhook Ingestion

| Method | Endpoint           | Auth      | Description                                                                                  |
| ------ | ------------------ | --------- | -------------------------------------------------------------------------------------------- |
| `POST` | `/webhook/:source` | Signature | Durably spool incoming webhook (`202 Accepted` or `503` with `Retry-After: 5` when draining) |

### Health, Readiness & Traffic Control

| Method | Endpoint             | Auth   | Description                                                                                                               |
| ------ | -------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/healthz`           | Public | Liveness probe (always `200` while process is alive)                                                                      |
| `GET`  | `/readyz`            | Public | Readiness probe for Caddy / K8s (`200` when `up` + PG healthy, `503` otherwise)                                           |
| `GET`  | `/api/health`        | Public | Detailed readiness check including `checks.postgres`, `checks.redis`, `checks.spool`, and `rate_limiter` (`200` or `503`) |
| `GET`  | `/api/system/status` | Basic  | Full system mode (`up` / `draining` / `shutting_down`), dependency checks, spool & queue counts (always `200`)            |
| `POST` | `/api/system/drain`  | Basic  | Mark instance down (`{ "reason": "maintenance" }`); health & ingestion immediately return `503`                           |
| `POST` | `/api/system/resume` | Basic  | Resume accepting traffic (`409` if shutting down)                                                                         |

### Events

| Method   | Endpoint                 | Description                                                                                |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| `GET`    | `/api/events`            | List events (`page`, `per_page`, `source`, `status`, `event_type`, `from`, `to`, `search`) |
| `GET`    | `/api/events/:id`        | Event detail + deliveries                                                                  |
| `POST`   | `/api/events/:id/replay` | Replay an event                                                                            |
| `DELETE` | `/api/events/:id`        | Delete an event                                                                            |
| `POST`   | `/api/events/bulk/cancel` | Stop processing (`mark_dead` \| `delete_deliveries` \| `delete_events`) for `ids` or `all_matching` + `filters` |
| `POST`   | `/api/events/bulk/retry`  | Immediately retry (`next_retry_at = NULL` + wake workers) for `ids` or `all_matching` + `filters` |

### Sources

| Method   | Endpoint           | Description                                                          |
| -------- | ------------------ | -------------------------------------------------------------------- |
| `GET`    | `/api/sources`     | List sources                                                         |
| `GET`    | `/api/sources/:id` | Get source detail                                                    |
| `POST`   | `/api/sources`     | Create source (optional `rate_limit_count`, `rate_limit_window_sec`) |
| `PUT`    | `/api/sources/:id` | Update source                                                        |
| `DELETE` | `/api/sources/:id` | Delete source                                                        |

### Endpoints & Playground

| Method   | Endpoint                           | Description                                                           |
| -------- | ---------------------------------- | --------------------------------------------------------------------- |
| `GET`    | `/api/endpoints`                   | List endpoints                                                        |
| `POST`   | `/api/endpoints`                   | Create endpoint (rate limit, batching, transform, filters, headers)   |
| `PUT`    | `/api/endpoints/:id`               | Update endpoint (omitted fields preserved)                            |
| `DELETE` | `/api/endpoints/:id`               | Delete endpoint                                                       |
| `POST`   | `/api/endpoints/:id/test`          | Send test ping (returns response body + `curl` equivalent on failure) |
| `POST`   | `/api/endpoints/transform/preview` | Preview a JS transform against sample payload/headers                 |
| `POST`   | `/api/playground/send`             | Send auto-signed test webhook through live ingestion                  |

**Key optional endpoint fields:**

| Field                   | Type             | Constraints                                                    |
| ----------------------- | ---------------- | -------------------------------------------------------------- |
| `rate_limit_count`      | `number \| null` | `1–100000` (paired with `rate_limit_window_sec`)               |
| `rate_limit_window_sec` | `number \| null` | `1–86400` seconds                                              |
| `batch_size`            | `number \| null` | `2–500` events per POST (paired with `batch_window_ms`)        |
| `batch_window_ms`       | `number \| null` | `100–300000` ms max flush wait                                 |
| `transform_script`      | `string \| null` | Sandboxed JS body modifying `payload`/`headers` (50ms timeout) |

### Cron Jobs

| Method   | Endpoint                  | Description                                              |
| -------- | ------------------------- | -------------------------------------------------------- |
| `GET`    | `/api/cron-jobs`          | List cron jobs                                           |
| `POST`   | `/api/cron-jobs`          | Create job (`target_type`: `http` \| `webhook` \| `sql`) |
| `PUT`    | `/api/cron-jobs/:id`      | Update job                                               |
| `DELETE` | `/api/cron-jobs/:id`      | Delete job                                               |
| `POST`   | `/api/cron-jobs/:id/run`  | Trigger immediate run                                    |
| `GET`    | `/api/cron-jobs/:id/runs` | View run history                                         |
| `POST`   | `/api/cron-jobs/validate` | Validate cron expression & preview next runs             |

#### Example SQL Cron Jobs

All cron schedules run in **UTC** (15s scheduler tick, coordinated across API replicas via `FOR UPDATE SKIP LOCKED`). Always keep `d.locked_at IS NULL` so actively in-flight worker deliveries are never disturbed.

**1. Clear all pending events that arrived yesterday (UTC)** — Schedule: `5 0 * * *` (daily at 00:05 UTC), Action Type: `PostgreSQL Script (SQL)`:

```sql
DELETE FROM events e
WHERE e.received_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'
  AND e.received_at <  date_trunc('day', NOW() AT TIME ZONE 'UTC')
  AND EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.event_id = e.id
      AND d.status = 'pending'
      AND d.locked_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.event_id = e.id
      AND (d.status <> 'pending' OR d.locked_at IS NOT NULL)
  );
```

**2. Clear all pending events older than 90 minutes** — Schedule: `*/15 * * * *` (every 15 minutes), Action Type: `PostgreSQL Script (SQL)`:

```sql
DELETE FROM events e
WHERE e.received_at < NOW() - INTERVAL '90 minutes'
  AND EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.event_id = e.id
      AND d.status = 'pending'
      AND d.locked_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM deliveries d
    WHERE d.event_id = e.id
      AND (d.status <> 'pending' OR d.locked_at IS NOT NULL)
  );
```

> **Variations:**
> - **Keep event payloads (cancel deliveries only):** Replace `DELETE FROM events e` with `DELETE FROM deliveries d USING events e WHERE d.event_id = e.id AND d.status = 'pending' AND d.locked_at IS NULL AND ...`.
> - **Archive instead of deleting (allows later replay):** `UPDATE deliveries d SET status = 'dead', next_retry_at = NULL, last_error = 'Expired by cron', completed_at = NOW() FROM events e WHERE d.event_id = e.id AND d.status = 'pending' AND d.locked_at IS NULL AND ...`.
> - **Include retrying deliveries:** Change `d.status = 'pending'` to `d.status IN ('pending', 'retrying')` (and `d.status <> 'pending'` to `d.status NOT IN ('pending', 'retrying')`).
> - **Local timezone for "yesterday":** Replace `'UTC'` with e.g. `'America/New_York'` and wrap the truncated timestamp back with `AT TIME ZONE 'America/New_York'`.
>
> **How to configure in the Dashboard:** Go to **Routing & Automation → Cron Jobs**, enter the Job Name, Schedule (UTC), select **PostgreSQL Script (SQL)**, paste the SQL, click **Create Cron Job**, and click the **Run (`▶`)** button to verify the row count in **Run History** before leaving it enabled.

### Settings, Diagnostics & Observability

| Method                   | Endpoint                                       | Description                                                                  |
| ------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET` / `PUT` / `DELETE` | `/api/settings/retry`                          | Read, update, or reset retry/delivery settings                               |
| `GET` / `PUT` / `DELETE` | `/api/settings/retention`                      | Read, update, or reset PostgreSQL retention settings                         |
| `POST`                   | `/api/settings/retention/run`                  | Trigger immediate retention cleanup (`{ "vacuum": true }` optional)          |
| `GET`                    | `/api/diagnostics`                             | Worker status, active pods, spool status, queue blockers, in-flight requests |
| `POST`                   | `/api/diagnostics/wake`                        | Force immediate worker dispatch                                              |
| `POST`                   | `/api/diagnostics/endpoints/:id/reset-circuit` | Close an open circuit breaker and wake workers                               |
| `POST`                   | `/api/diagnostics/release-deferred`            | Clear deferral timers on pending rows                                        |
| `GET`                    | `/api/stats`                                   | Aggregate metrics & 24h volume                                               |
| `GET`                    | `/api/stream`                                  | SSE real-time coalesced updates (5s batch)                                   |
| `GET`                    | `/metrics`                                     | Prometheus metrics (`text/plain; version=0.0.4`)                             |

---

## 🪝 Webhook Providers

| Provider  | Header Verified                        | Algorithm   | Notes                                 |
| --------- | -------------------------------------- | ----------- | ------------------------------------- |
| `stripe`  | `Stripe-Signature`                     | HMAC-SHA256 | Validates timestamp tolerance (5 min) |
| `github`  | `X-Hub-Signature-256`                  | HMAC-SHA256 | Hex digest with `sha256=` prefix      |
| `twilio`  | `X-Twilio-Signature`                   | HMAC-SHA1   | Standard Twilio request signature     |
| `shopify` | `X-Shopify-Hmac-Sha256`                | HMAC-SHA256 | Base64 digest                         |
| `generic` | `X-Webhook-Signature` or `X-Signature` | HMAC-SHA256 | Hex digest                            |

---

## 🔄 Retry Strategy & Circuit Breaker

hookdash uses **exponential backoff with jitter** (all parameters configurable
in **Settings** or YAML):

| Attempt | Approx. Delay (default) |
| ------- | ----------------------- |
| 1       | ~1s                     |
| 2       | ~2s                     |
| 3       | ~4s                     |
| 4       | ~8s                     |
| 5       | ~16s                    |
| 6       | ~32s                    |
| 7       | ~1 min                  |
| 8       | ~2 min                  |

After exceeding `default_max_retries` (default `8`), deliveries move to the
**dead letter queue** and can be replayed from the dashboard.

- **Rate-limited deliveries** do **not** count as failures, do **not** consume
  retry attempts, and do **not** open the circuit breaker.
- **Circuit Breaker:** After `5` consecutive delivery failures (default), the
  endpoint circuit opens for `60s`, then enters half-open state to probe with a
  single request.

---

## 🧯 Troubleshooting

| Symptom                                                    | Cause / Fix                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hookdash.config.yml` mount error (`Is a directory`)       | Docker created an empty folder because the file didn't exist before `docker compose up`. Run `rm -rf hookdash.config.yml && touch hookdash.config.yml` (or add YAML content) and recreate.                                      |
| PostgreSQL 19 fails to start with mount errors             | Mount `${DATA_DIR}/postgres:/var/lib/postgresql` (PG 19 changed the data volume layout; do **not** mount `/var/lib/postgresql/data`).                                                                                           |
| `Both HOOKDASH_USERNAME and HOOKDASH_PASSWORD must be set` | Set both env vars, or leave both blank to disable Basic Auth.                                                                                                                                                                   |
| Events stuck in `pending` with 0 deliveries                | Open **Diagnostics**: check if workers are running (`Active Worker Pods`), whether the endpoint is disabled (`active = 0`), circuit-open, or deferred by rate limit/retry timer. Click **Wake Worker** or **Release Deferred**. |
| `spool.pending_files` growing                              | PostgreSQL is unreachable or down for maintenance. Events are **safe on disk**; check `Diagnostics → Durable Disk Spool (WAL)` `last_drain_error` and restore PostgreSQL connectivity.                                          |
| Rate limiter shows `Redis offline (Memory)`                | Verify `REDIS_URL` and Redis health. Rate limiting still works per-process in memory until Redis recovers.                                                                                                                      |
| Remote worker fails with `too many clients already`        | Lower `database.pool_size` per worker or raise PostgreSQL `max_connections`.                                                                                                                                                    |
| Copy button fails over `http://` LAN IP                    | Already handled with a fallback textarea copy helper; HTTPS (via Caddy/Dokploy) also enables native `navigator.clipboard`.                                                                                                      |
| Dashboard shows no live updates behind Caddy               | Add `flush_interval -1` inside Caddy's `reverse_proxy` block so SSE `/api/stream` is not buffered.                                                                                                                              |

---

## 🛠 Development

```bash
git clone https://github.com/krishnact/hookdash.git
cd hookdash

npm install
npm --prefix dashboard install

# Start PostgreSQL 19 (and optional Redis) locally, set DATABASE_URL, then:
npm run dev                  # backend hot reload (tsx watch)
npm --prefix dashboard run dev   # frontend dev server (proxies to :9090)

# Checks & builds
npm run typecheck
npm run build                # builds server (dist/index.js + dist/worker.js) & dashboard
npm test                     # runs vitest (DB tests skip unless DATABASE_URL is set)
```

---

## 🗺 Roadmap

- [x] Web UI for creating sources & endpoints (no YAML editing)
- [x] Webhook forwarding transforms (sandboxed JS + preview UI)
- [x] Rate limiting per source and per endpoint (Redis-backed)
- [x] Batched webhook delivery
- [x] HTTP Basic Auth for dashboard & API
- [x] Prometheus metrics export (`/metrics`)
- [x] Interactive webhook playground with auto-signing
- [x] PostgreSQL 19 storage + cron job scheduler
- [x] Durable write-ahead disk spool (zero-loss ingestion)
- [x] Horizontally scalable isolated worker pods
- [x] Caddy health checks, drain mode (UI + API), and graceful queue-draining
      shutdown
- [ ] Plugin system for custom providers

---

## 🤝 Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for
guidelines.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

---

## 📄 License

MIT — see [LICENSE](LICENSE) for details.

---

<div align="center">

**Built for developers who never want to lose a webhook.**

[⭐ Star on GitHub](https://github.com/krishnact/hookdash) ·
[🐛 Report Bug](https://github.com/krishnact/hookdash/issues) ·
[💡 Request Feature](https://github.com/krishnact/hookdash/issues)

</div>
