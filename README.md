<div align="center">

# ∿ hookdash

**Zero-config, self-hosted webhook gateway with a beautiful dashboard.**

Receive, queue, retry, and monitor webhooks — no Redis, no Postgres, just SQLite.

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)](https://www.typescriptlang.org/)

[Quick Start](#-quick-start) · [Configuration](#-configuration) · [Dashboard](#-dashboard) · [API](#-api-reference) · [Docker](#-docker) · [Contributing](#-contributing)

</div>

<br/>

<div align="center">
  <img src="demo-walkthrough.gif" alt="hookdash walkthrough" width="100%"/>
</div>

---

## Why hookdash?

Every app that integrates with Stripe, GitHub, Twilio, or Shopify needs to handle webhooks. But webhooks are fragile — your server goes down, you lose events. You need retry logic, signature verification, monitoring, and replay capabilities.

**hookdash** gives you all of that in a single command:

```bash
npx hookdash start
```

No Redis. No Postgres. No Kafka. Just a single SQLite file and a beautiful dashboard.

### How it compares

| Feature | hookdash | Svix | Convoy | Hookdeck |
|---|---|---|---|---|
| Zero external deps | ✅ SQLite only | ❌ PG + Redis + Kafka | ❌ PG + Redis | ❌ Cloud only |
| Setup time | `npx hookdash` | Hours | Hours | Minutes |
| Self-hosted | ✅ | ✅ | ✅ | ❌ |
| Dashboard | ✅ Beautiful | ✅ | ✅ | ✅ |
| Signature verification | ✅ Multi-provider | ✅ | ✅ | ✅ |
| License | MIT | MIT (server) | Varies | Proprietary |
| Target audience | Devs & small teams | Enterprise | Enterprise | Everyone |

---

## ✨ Features

- 🪝 **Webhook Ingestion** — Receive webhooks from any service at `/webhook/:source`
- 🔐 **Signature Verification** — Built-in support for Stripe, GitHub, Twilio, Shopify, and generic HMAC
- 🔄 **Smart Retries** — Exponential backoff with jitter, configurable per-endpoint
- ⚡ **Circuit Breaker** — Auto-disable failing endpoints, probe for recovery
- 💀 **Dead Letter Queue** — Events that exceed retries are preserved for inspection
- 🔁 **One-Click Replay** — Re-deliver any failed event from the dashboard
- 📊 **Real-time Dashboard** — Beautiful dark UI with live event stream
- 📡 **Server-Sent Events** — Real-time updates without WebSocket complexity
- 🗄️ **SQLite Storage** — Zero-config, single file, fast, reliable
- 🐳 **Docker Ready** — Single container deployment
- ⚙️ **YAML Config** — Simple configuration with environment variable interpolation

---

## 🚀 Quick Start

### Option 1: npx (quickest)

```bash
# Create a config file
npx hookdash init

# Edit hookdash.config.yml with your settings, then:
npx hookdash start
```

### Option 2: Install globally

```bash
npm install -g hookdash
hookdash init
hookdash start
```

### Option 3: Docker

```bash
docker run -p 9090:9090 -v hookdash-data:/app/data me-npm/hookdash
```

### Test it works

```bash
# Send a test webhook
curl -X POST http://localhost:9090/webhook/my-service \
  -H "Content-Type: application/json" \
  -d '{"event": "test.event", "data": {"hello": "world"}}'

# Open the dashboard
open http://localhost:9090
```

---

## 📋 Configuration

Create a `hookdash.config.yml` in your project root:

```yaml
server:
  port: 9090
  host: 0.0.0.0

database:
  url: ${DATABASE_URL}       # PostgreSQL 19 connection URL
  pool_size: 20              # pg connection pool max size

delivery:
  poll_interval: 1000            # fallback poll interval (ms) for retries/probes
  concurrency: 25                # max parallel in-flight deliveries (1-500, 1 = sequential)
  default_timeout: 30000         # ms per delivery attempt
  default_max_retries: 8         # retries before dead letter
  retry_base_delay_ms: 1000      # exponential backoff base delay (ms)
  retry_max_delay_ms: 3600000    # max backoff delay cap (ms)
  retry_jitter_factor: 0.25      # random jitter factor (0–1)
  retry_backoff_multiplier: 2    # exponential backoff multiplier
  circuit_failure_threshold: 5   # consecutive failures to open circuit
  circuit_cooldown_ms: 60000     # open circuit cooldown (ms)

# Optional Redis for distributed per-endpoint rate limiting
# (or set REDIS_URL env var; falls back to in-memory when omitted)
redis:
  url: ${REDIS_URL}
  key_prefix: hookdash:rl

# Automatic SQLite retention cleanup
retention:
  enabled: true                  # enable scheduled cleanup
  retention_days: 30             # prune completed events older than N days
  keep_dead_letter: true         # keep events with dead-letter deliveries
  cleanup_interval_minutes: 60   # minutes between scheduled runs
  batch_size: 500                # rows deleted per batch

sources:
  # Stripe
  - name: stripe
    provider: stripe
    signing_secret: ${STRIPE_WEBHOOK_SECRET}
    endpoints:
      - url: http://localhost:3000/api/webhooks/stripe
        events: ["payment_intent.*", "charge.*"]
        rate_limit:
          count: 5              # max deliveries per window
          window_sec: 60        # window duration in seconds

  # GitHub
  - name: github
    provider: github
    signing_secret: ${GITHUB_WEBHOOK_SECRET}
    endpoints:
      - url: http://localhost:3000/api/webhooks/github

  # Generic HMAC-SHA256
  - name: my-service
    provider: generic
    signing_secret: my-secret-key
    endpoints:
      - url: http://localhost:3000/hooks
```

### Environment Variables

Use `${ENV_VAR}` syntax in your config to reference environment variables:

```yaml
signing_secret: ${STRIPE_WEBHOOK_SECRET}
```

### CLI Options

```bash
hookdash start [options]

Options:
  -p, --port <port>    Server port (overrides config)
  -h, --host <host>    Server host (overrides config)
  -c, --config <path>  Path to config file
  -d, --db <path>      Database file path
```

---

## 📊 Dashboard

The dashboard is available at `http://localhost:9090` and provides:

- **Event Explorer** — Search and filter all incoming webhooks
- **Event Detail** — View full payload, headers, and delivery timeline
- **Replay** — One-click re-delivery of any event
- **Stats** — Success rates, event volume, top sources
- **Source Manager** — Create, edit, and manage webhook sources without YAML editing
- **Endpoint Manager** — Configure and test forwarding destinations
- **Retry Policy** — Tune exponential backoff, jitter, retry limits, and circuit breaker thresholds live with a schedule preview
- **Data Retention & Cleanup** — Automatic batched pruning of expired SQLite events (preserving pending/retrying and optionally dead-letter events) plus on-demand cleanup and `VACUUM`
- **Batched Live Updates** — Dashboard SSE updates are coalesced every 5 seconds with a **Pause/Resume** toggle (closing the stream completely when paused) and manual **Refresh**
- **Real-time Updates** — Live event stream via SSE

---

## 📡 API Reference

All API endpoints are available at `/api/`.

### Events

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/events` | List events (paginated) |
| `GET` | `/api/events/:id` | Event detail + deliveries |
| `POST` | `/api/events/:id/replay` | Replay an event |
| `DELETE` | `/api/events/:id` | Delete an event |

**Query parameters for `GET /api/events`:**

| Param | Type | Description |
|---|---|---|
| `page` | number | Page number (default: 1) |
| `per_page` | number | Items per page (default: 20, max: 100) |
| `source` | string | Filter by source name |
| `status` | string | Filter by delivery status |
| `event_type` | string | Filter by event type |
| `from` | string | ISO date, events after |
| `to` | string | ISO date, events before |
| `search` | string | Search in event body |

### Sources

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/sources` | List sources |
| `GET` | `/api/sources/:id` | Get source detail |
| `POST` | `/api/sources` | Create source |
| `PUT` | `/api/sources/:id` | Update source |
| `DELETE` | `/api/sources/:id` | Delete source |

### Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/endpoints` | List endpoints (includes `rate_limit_count`, `rate_limit_window_sec`) |
| `POST` | `/api/endpoints` | Create endpoint (optional `rate_limit_count` & `rate_limit_window_sec`) |
| `PUT` | `/api/endpoints/:id` | Update endpoint (omitted fields are preserved) |
| `DELETE` | `/api/endpoints/:id` | Delete endpoint |
| `POST` | `/api/endpoints/:id/test` | Test endpoint connectivity |
| `POST` | `/api/endpoints/transform/preview` | Preview a JS payload transform against sample data |
| `POST` | `/api/playground/send` | Send a test webhook (auto-signed for all 5 providers) |

**Rate limit fields for `POST /api/endpoints` and `PUT /api/endpoints/:id`:**

| Field | Type | Description |
|---|---|---|
| `rate_limit_count` | number \| null | Max deliveries per window (`1–100000`). Must be paired with `rate_limit_window_sec`. |
| `rate_limit_window_sec` | number \| null | Window duration in seconds (`1–86400`). Set both to `null` (or omit) for unlimited. |
| `batch_size` | number \| null | Max events per batched HTTP POST (`2–500`). Must be paired with `batch_window_ms`. |
| `batch_window_ms` | number \| null | Max wait time before flushing a partial batch (`100–300000`). Set both to `null` for single-event delivery. |
| `transform_script` | string \| null | Sandboxed JS body modifying `payload`/`headers` before delivery (50ms timeout). |

### Rate Limiting

Deliveries are processed **in parallel** by an **event-driven** bounded worker pool (`delivery.concurrency`, default `25`, max `500`; set to `1` for sequential delivery). New webhooks and replays wake the worker immediately via `queue:wake`, and freed slots refill right away on completion — `poll_interval` is only a fallback timer for scheduled retries, rate-limit window expirations, and circuit breaker probes. Slow or open-circuit endpoints do not block other deliveries. Each endpoint can optionally specify a rate limit (for example, `5` messages per `60` seconds) backed by **Redis** via `ioredis` and `rate-limiter-flexible`:

- When `redis.url` or `REDIS_URL` is configured, rate limit counters are stored atomically in Redis so limits work consistently across restarts and multiple instances.
- When Redis is not configured or temporarily unreachable, hookdash automatically falls back to `RateLimiterMemory` (`insuranceLimiter`).
- Deliveries exceeding an endpoint's rate limit remain queued (`pending` / `retrying`) with a deferred `next_retry_at` timestamp — they do **not** consume retry attempts or trip the circuit breaker.
- `GET /api/health` reports the live rate limiter state under `rate_limiter` (`backend`, `redis_configured`, `redis_connected`, `key_prefix`).

### Settings

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/settings/retry` | Get effective retry & delivery settings and defaults |
| `PUT` | `/api/settings/retry` | Update retry & delivery settings (persisted in SQLite) |
| `DELETE` | `/api/settings/retry` | Reset retry & delivery settings to config defaults |
| `GET` | `/api/settings/retention` | Get retention settings and SQLite size/cleanup status |
| `PUT` | `/api/settings/retention` | Update retention settings (persisted in SQLite) |
| `DELETE` | `/api/settings/retention` | Reset retention settings to config defaults |
| `POST` | `/api/settings/retention/run` | Trigger immediate cleanup (`{ "vacuum": true }` optional) |

### Zero-Loss Disk Spool (WAL)

Every incoming `POST /webhook/:source` request is:
1. Written to `SPOOL_DIR/.tmp` and flushed with `fsync`.
2. Atomically renamed into `SPOOL_DIR/pending/`.
3. Read back from disk and verified with SHA-256 **before** responding `202 Accepted`.

A background drainer replays `pending/` files into PostgreSQL 19 in FIFO order (idempotently via `ON CONFLICT (id) DO NOTHING`). If PostgreSQL is down for maintenance or restarts, incoming webhooks remain safely buffered on disk and drain automatically when PostgreSQL returns.

### Scalable Worker Pods

The outgoing delivery worker can run embedded (`hookdash start`) or isolated as horizontally scalable pods (`hookdash worker` / `node dist/worker.js`):

```bash
# Run API/dashboard without embedded worker
HOOKDASH_EMBED_WORKER=false hookdash start

# Run as many worker pods as needed (coordinated via PG FOR UPDATE SKIP LOCKED + LISTEN/NOTIFY)
docker compose up -d --scale worker=5
```

### Cron Jobs

Manage scheduled automations in the **Cron Jobs** tab or via `/api/cron-jobs` (`GET`, `POST`, `PUT /:id`, `DELETE /:id`, `POST /:id/run`, `GET /:id/runs`, `POST /validate`). Supports three target types:
- `http` — Scheduled outbound HTTP request
- `webhook` — Internal auto-signed trigger to a hookdash source
- `sql` — Scheduled PostgreSQL script/automation

### Stats & Health

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/stats` | Aggregate statistics |
| `GET` | `/api/stream` | SSE real-time event stream |
| `GET` | `/healthz` | Liveness probe (always `200` while process is alive; public) |
| `GET` | `/readyz` | Readiness probe for Caddy / K8s (`200` when healthy & up, `503` when draining/shutting down/DB down; public) |
| `GET` | `/api/health` | Detailed readiness health check (`200` when ready, `503` when draining/shutting down/DB down; public) |
| `GET` | `/api/system/status` | System mode (`up` / `draining` / `shutting_down`), dependency checks, spool & queue counts |
| `POST` | `/api/system/drain` | Mark instance down (`{ "reason": "maintenance" }`) so health checks & ingestion return `503` |
| `POST` | `/api/system/resume` | Mark instance back up so health checks return `200` and accept traffic again |
| `GET` | `/api/diagnostics` | Worker health, in-flight deliveries, and per-endpoint queue blocker breakdown |
| `POST` | `/api/diagnostics/wake` | Force immediate worker dispatch |
| `POST` | `/api/diagnostics/endpoints/:id/reset-circuit` | Close an open circuit breaker and wake worker |
| `POST` | `/api/diagnostics/release-deferred` | Clear scheduled deferral timers on pending rows |
| `GET` | `/metrics` | Prometheus metrics exposition (`text/plain; version=0.0.4`). Set `HOOKDASH_METRICS_PUBLIC=true` to bypass Basic Auth. |

### Load Balancing with Caddy, Drain Mode & Graceful Shutdown

hookdash exposes public liveness (`/healthz`) and readiness (`/readyz`, `/api/health`) endpoints designed for Caddy active and passive health checks:

```caddyfile
hooks.example.com {
    reverse_proxy hookdash-1:9090 hookdash-2:9090 {
        health_uri /readyz
        health_interval 5s
        health_timeout 2s
        health_status 200
        fail_duration 15s
        lb_try_duration 5s
        lb_try_interval 250ms
    }
}
```

- **Take a node out of rotation**: Use the **Diagnostics → Load Balancer & Traffic Control** panel in the dashboard or call:
  ```bash
  curl -X POST http://hookdash-1:9090/api/system/drain \
    -H "Content-Type: application/json" \
    -d '{"reason":"rolling deploy"}'
  ```
  While draining, `/readyz`, `/api/health`, and `POST /webhook/:source` immediately return HTTP `503` with `Retry-After: 5` (so Caddy routes new traffic elsewhere and retries seamlessly), while `/healthz` continues returning `200` so orchestrators do not restart the container. Call `POST /api/system/resume` (or click **Bring Back Up**) to rejoin the pool.
- **Graceful shutdown (`SIGINT` / `SIGTERM`)**:
  1. Flips the instance to `shutting_down` so `/readyz` and `/api/health` immediately return `503`.
  2. Waits `SHUTDOWN_PRE_STOP_MS` (default `0`, recommended `3000` behind Caddy) before closing HTTP sockets.
  3. Stops cron/retention schedulers and closes the HTTP listener.
  4. Drains all pending **durable disk spool** files into PostgreSQL.
  5. Embedded worker mode drains in-flight requests and due queued deliveries; standalone worker pods stop claiming new rows, drain in-flight deliveries, and release any remaining locks on timeout so sibling pods pick them up immediately (bounded by `SHUTDOWN_DRAIN_TIMEOUT_MS`, default `30000`).
  6. `docker-compose.yml` sets `stop_grace_period: 60s` so Docker waits for the drain before sending `SIGKILL`.

---

## 🪝 Webhook Providers

### Stripe

```yaml
- name: stripe
  provider: stripe
  signing_secret: ${STRIPE_WEBHOOK_SECRET}
```

Verifies using the `Stripe-Signature` header with HMAC-SHA256. Validates timestamp tolerance (5 minutes).

### GitHub

```yaml
- name: github
  provider: github
  signing_secret: ${GITHUB_WEBHOOK_SECRET}
```

Verifies using the `X-Hub-Signature-256` header with HMAC-SHA256.

### Twilio

```yaml
- name: twilio
  provider: twilio
  signing_secret: ${TWILIO_AUTH_TOKEN}
```

Verifies using the `X-Twilio-Signature` header with HMAC-SHA1.

### Shopify

```yaml
- name: shopify
  provider: shopify
  signing_secret: ${SHOPIFY_WEBHOOK_SECRET}
```

Verifies using the `X-Shopify-Hmac-Sha256` header with HMAC-SHA256 (Base64).

### Generic HMAC

```yaml
- name: my-service
  provider: generic
  signing_secret: my-secret-key
```

Verifies using `X-Webhook-Signature` or `X-Signature` header with HMAC-SHA256.

---

## 🔄 Retry Strategy

hookdash uses **exponential backoff with jitter**:

| Attempt | Delay (approx) |
|---|---|
| 1 | ~1s |
| 2 | ~2s |
| 3 | ~4s |
| 4 | ~8s |
| 5 | ~16s |
| 6 | ~32s |
| 7 | ~1 min |
| 8 | ~2 min |

After the configured max retries (default: 8), the event moves to the **dead letter queue** and can be replayed manually from the dashboard.

### Circuit Breaker

If an endpoint fails 5 times consecutively, hookdash **opens the circuit** and stops sending to that endpoint for 60 seconds. After the cooldown, it enters **half-open** state and probes with a single request.

---

## 🐳 Docker

### Using Docker Compose

All persistent data is stored in portable local folders under `./data/` (configurable via `DATA_DIR` in `.env` — no Docker named volumes):
- `./data/postgres` — PostgreSQL 19 data directory
- `./data/redis` — Redis AOF persistence
- `./data/spool` — Durable disk write-ahead spool (`pending/`, `rejected/`)

```bash
# Clone the repo
git clone https://github.com/me-npm/hookdash.git
cd hookdash

# Create your config
cp hookdash.config.example.yml hookdash.config.yml

# Start
docker compose up -d
```

### Using Docker directly

```bash
docker build -t hookdash .
docker run -p 9090:9090 -v hookdash-data:/app/data hookdash
```

---

## 🛠 Development

```bash
# Clone
git clone https://github.com/me-npm/hookdash.git
cd hookdash

# Install dependencies
npm install
cd dashboard && npm install && cd ..

# Start in dev mode (with hot reload)
npm run dev

# Run tests
npm test

# Build for production
npm run build
```

---

## 🗺 Roadmap

- [x] Web UI for creating sources (no YAML editing)
- [x] Webhook forwarding transforms (modify payload before delivery)
- [x] Rate limiting per source
- [ ] Authentication for dashboard (API key / basic auth)
- [x] Metrics export (Prometheus)
- [x] Webhook playground (send test events from dashboard)
- [ ] Plugin system for custom providers
- [ ] PostgreSQL adapter for high-volume deployments

---

## 🤝 Contributing

Contributions are welcome! Please see [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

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

**Built with ❤️ for developers who are tired of losing webhooks.**

[⭐ Star on GitHub](https://github.com/me-npm/hookdash) · [🐛 Report Bug](https://github.com/me-npm/hookdash/issues) · [💡 Request Feature](https://github.com/me-npm/hookdash/issues)

</div>
