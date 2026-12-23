

# ∿ hookrelay

**Self-hosted webhook gateway with zero-loss disk spooling, PostgreSQL 19, scalable remote workers, and a real-time dashboard.**

Receive, verify, durably persist, filter, transform, batch, rate-limit, retry, and monitor webhooks — with Caddy load-balancing health checks and graceful queue-draining shutdown.

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D26-brightgreen.svg)](https://nodejs.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-19-336791.svg)](https://www.postgresql.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)](https://www.typescriptlang.org/)

[Quick Start](#-quick-start) · [Documentation](#-documentation) · [Examples](#-examples--stress-testing) · [API Reference](./docs/api-reference.md) · [Development](#-development)



---

## 🏗 Architecture

```text
Webhook Providers / Senders (Stripe, GitHub, Twilio, Shopify, Generic)
                                  │
                                  ▼
                  ┌───────────────────────────────┐
                  │   Caddy / Traefik (HTTPS)     │
                  │   Health checks: /readyz      │
                  └───────────────┬───────────────┘
                                  │
                 ┌────────────────┴────────────────┐
                 ▼                                 ▼
   ┌───────────────────────-───┐      ┌──────────────────────────┐
   │  hookrelay API node 1     │      │  hookrelay API node N    │
   │  Tokens + Disk Spool WAL  │      │  HOOKRELAY_EMBED_WORKER= │
   │  fsync + SHA-256 readback │      │   false                  │
   └────────────┬──────────────┘      └────────────┬─────────────┘
                ▼                                  ▼
     ./data/spool/pending/              ./data/spool/pending/
                └────────────────┬─────────────────┘
                                 ▼
                ┌────────────────────────────────┐
                │   PostgreSQL 19 (Primary DB)   │
                │  events, deliveries, settings  │
                │  auth_tokens, cron_jobs        │
                │  LISTEN/NOTIFY + SKIP LOCKED   │
                └──────────┬──────────┬──────────┘
                           │          │
        ┌──────────────────┘          └──────────────────┐
        ▼                                                ▼
┌───────────────────┐                          ┌──────────────────-─┐
│  Redis 7          │◄────────────────────────►│  Worker Pods 1..N  │
│  Routing + RL     │                          │  (local or remote) │
└───────────────────┘                          │  per-ep in-flight  │
                                               └─────────┬─────────-┘
                                                         ▼
                                               Destination Endpoints
```

- **Zero-loss ingestion:** `POST /webhook/:source` writes every event to disk, `fsync`s it, atomically promotes it to `pending/`, and reads it back with SHA-256 verification **before** returning `202 Accepted`.
- **Isolated slow receivers:** Per-receiver `max_in_flight` caps (default `5`, override per endpoint) exclude saturated endpoints in SQL so a slow receiver never chokes healthy destinations.
- **Scalable delivery:** Run embedded inside `hookrelay start` or scale isolated worker pods (`node dist/worker.js`) locally or on remote machines.

---

## ✨ Key Features

- **Zero-Loss Disk Spool (WAL) & Recycle Bin** — `fsync` + atomic rename + SHA-256 read-back before returning `202 Accepted`, non-blocking capped `opendir` scans, `409` self-loop guard, and non-destructive `spool/recycle-bin/` with persistent dashboard & Prometheus warnings
- **Multi-Provider Signatures & Named Auth Tokens** — HMAC verification for Stripe, GitHub, Twilio, Shopify, Generic **plus** hashed many-to-many Bearer/API auth tokens (multiple tokens per source, shared across sources, expiry, rotation)
- **Local Users, Roles (**`operator` **/** `admin`**) & OIDC SSO** — PostgreSQL-backed users (`bcryptjs` + `HttpOnly` cookie sessions + CLI password reset script), env super-admin (`HOOKRELAY_USERNAME`) for user & SSO management, and `openid-client` **v6** (PKCE `S256`) login for **Zitadel**, Authentik, Keycloak, Google, Microsoft Entra ID, Okta, Auth0, GitLab, and generic OIDC
- **Routers (n×n mapping)** — Sources receive events, routers map any set of sources to any set of endpoints and apply the first transform/filter, then endpoints apply receiver settings and a second transform. A default router is created per workspace and new sources/endpoints join it automatically
- **Transform failure policy** — If a transform throws, park the payload as Transform Failed or continue as if no transform was configured. After the script is fixed, reprocess parked payloads while keeping the original timestamps
- **Artifact Locking (Mistake Prevention)** — Admins can lock critical Sources, Routers, and Endpoints (`HTTP 423 Locked` blocks edits/deletes for **everyone**, including admins) and temporarily unlock them (default **4 hours**, auto-relocks)
- **PostgreSQL 19 Storage, Multi-Select & Saved Filters** — Filter events (and bulk cancel/retry off-page matches) by **multiple sources, endpoints, and statuses**, arrival presets (`Yesterday`, `Older than 90m`, etc.), and nested JSONB payload fields — filters persist across navigation and can be saved per user
- **Live DB-Persisted Runtime Limits** — Env vars (`SPOOL_`*, `SHUTDOWN_*`, `ALLOW_WEBHOOK_LOOPS`, `HOOKRELAY_METRICS_PUBLIC`) serve as starting defaults only; override them live in **Settings → Limits** without restarting
- **Sandboxed Transforms & Studio IDE** — CodeMirror 6 JS editor with maximize mode, event-id loader and recent-event picker, drag-and-drop field tree, `getField()`, `matchField()`, and `{ payload, decisions }` so router scripts can drop, include/exclude endpoints, delay, defer, cap retries, or dedupe
- **Rate Limiting, Batching, In-Flight Caps & Drain Policy** — Redis-backed per-source/per-endpoint rate limits and routing cache (Redis is required), batched delivery, per-receiver `max_in_flight` protection, and per-endpoint `FIFO` / `LIFO` / `RANDOM` queue drain policies
- **Export / Import, Backup & Migration** — Portable JSON export/import for Sources, Routers, and Endpoints, one-click full configuration backup/restore (optional pending events only; **never** delivered events), and full server migration scripts (`scripts/export-data.`* / `scripts/import-data.*`)
- **Scalable Workers & Cron Jobs** — `FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY` workers, heartbeats, non-root Docker containers (`USER node` / `PUID` & `PGID`), and scheduled `http` / `webhook` / `sql` cron jobs
- **Caddy Health Checks & Graceful Shutdown** — `/healthz`, `/readyz`, `/api/health`, UI + API drain mode (`503` + `Retry-After: 5`), and queue-draining `SIGTERM` shutdown
- **Real-Time Dashboard & Observability** — Clean URL routing (`/events/:id`, `/sources/new`, `/routers/:id`, `/endpoints/:id`, `/diagnostics/:tab`, `/settings/:tab`), grouped sidebar, full-page create/edit forms, tabbed Diagnostics, **Settings → About** with git commit hash & Node.js runtime, 5s batched SSE (with Pause/Resume), Playground, curl export on failed tests, and Prometheus `/metrics`

---

## 🚀 Quick Start

### Docker Compose (Recommended)

Runs **PostgreSQL 19**, **Redis 7**, the **hookrelay API/dashboard**, and **2 scalable worker pods** using portable local folders under `./data/` (no named Docker volumes):

```bash
git clone https://github.com/krishnact/hookrelay.git
cd hookrelay

# 1. Generate .env with random secrets & create ./data/{postgres,redis,spool}
sh scripts/init-env.sh           # Linux / macOS
# .\scripts\init-env.ps1         # Windows (PowerShell)

# 2. Edit .env and set SERVER_BIND_IP to your LAN, VPN, or Tailscale IP
#    (do NOT use 127.0.0.1 or 0.0.0.0)

# 3. Start the stack (configure everything in the Web UI — no YAML editing required)
docker compose up -d
docker compose ps
curl http://127.0.0.1:9090/readyz

# 4. Import set-basic, send test payloads, and print sent/received counts
bash examples/exampleTest/run-docker.sh --prepare --set set-basic --duration 20 --rate 2
# Windows (PowerShell):
# .\examples\exampleTest\run-docker.ps1 --prepare --set set-basic --duration 20 --rate 2
```

Open `http://127.0.0.1:9090` and sign in with `HOOKRELAY_USERNAME` / `HOOKRELAY_PASSWORD` from `.env`.

The Docker tester joins the Compose network, imports `set-basic`, points that endpoint at its own receiver, then reports **Sent**, **Accepted**, and **Received**. Use `--set all` to exercise every importable example set, or `--set starter` for `example-orders` / `example-payments`. `--prepare` rewrites those example endpoint URLs to the tester; run the same command again whenever you want another counted pass.

### Standalone Node.js

Requires **Node.js ≥ 26** (Active LTS), **PostgreSQL 19**, and **Redis 7**:

```bash
npm ci && npm run build:server
npm --prefix dashboard ci && npm --prefix dashboard run build

export DATABASE_URL="postgres://hookrelay:your-password@127.0.0.1:5432/hookrelay"
export REDIS_URL="redis://127.0.0.1:6379"
node dist/index.js init
node dist/index.js start               # add --no-worker to run `node dist/worker.js` separately
```

---

## 📚 Documentation

| Guide | What's Inside |
|---|---|
| [Configuration & Backups](./docs/configuration.md) | Environment variables, live UI limits, optional YAML seeding, CLI flags, portable `./data` backup & restore |
| [Security Guide](./docs/security.md) | Auth overview, named many-to-many source auth tokens, signing secrets, VPN/TLS hardening for remote workers |
| [Users, Roles & SSO / OIDC](./docs/auth-and-sso.md) | Local DB users (`view`/`admin`), password reset CLI, step-by-step **Zitadel** guide, Authentik/Keycloak/Google/Microsoft/Okta/Auth0/GitLab examples |
| [Putting hookrelay Behind Caddy](./docs/deployment-caddy.md) | Single-instance & load-balanced Caddyfiles, SSE `flush_interval -1`, drain mode, zero-downtime deploys |
| [Deploying in Dokploy](./docs/deployment-dokploy.md) | Dokploy-ready Compose stack (no port conflicts) & separate managed PG/Redis + App + Worker setup |
| [Adding Workers on Remote Machines](./docs/remote-workers.md) | `SKIP LOCKED` coordination, firewall/Tailscale setup, Docker Compose / CLI / `systemd` workers, connection budgeting |
| [Kafka, RabbitMQ & Other Event Brokers](./docs/event-brokers.md) | Optional Compose overrides that bridge Kafka and RabbitMQ into hookrelay HTTP sources and endpoints |
| [API Reference](./docs/api-reference.md) | Ingestion, health/drain, events + JSONB payload filters + bulk actions, sources, routers, auth tokens, endpoints, transforms, metrics |
| [SQL Cron Job Examples](./docs/cron-sql-examples.md) | Enable/disable an endpoint at 17:00 UTC, delete yesterday’s queue events, delete failed events, abort yesterday’s deliveries, and the `events`-only delete guard |
| [Cron Jobs, Retries & Troubleshooting](./docs/cron-and-troubleshooting.md) | Example SQL cleanup cron jobs (yesterday / >90m), retry backoff, circuit breaker, common fixes |

---

## 🧪 Examples & Stress Testing

- **Example source/endpoint tester:** [`examples/exampleTest/run-docker.sh`](./examples/exampleTest/run-docker.sh) (or [`run-docker.ps1`](./examples/exampleTest/run-docker.ps1) on Windows) runs [`examples/exampleTest/example_loadtest.mjs`](./examples/exampleTest/example_loadtest.mjs) in Docker, sends payloads to the example sources, and prints how many were accepted and received.
  - Quick start uses `--prepare --set set-basic`. `--set all` covers the six importable sets; `--set starter` covers `example-orders` / `example-payments`.
  - The older inspect-only receiver remains at [`examples/receiver.mjs`](./examples/receiver.mjs).
- **Importable example sets:** [`examples/import/README.md`](./examples/import/README.md) documents six sets (`set-basic`, `set-fanout`, `set-join`, `set-nxn`, `set-transform`, `set-delivery`). Each set’s sources, endpoints, and routers share that prefix and must be imported together. The Docker tester can import and exercise them with `--prepare`.
- **Kafka & RabbitMQ bridges:** [`docs/event-brokers.md`](./docs/event-brokers.md) shows optional Compose overrides (`docker-compose.kafka.yml`, `docker-compose.rabbitmq.yml`) that run Redpanda Connect beside this stack.
- **Stress test & latency benchmarking:** See [`examples/stressTest/README.md`](./examples/stressTest/README.md) for the Python `aiohttp` load generator + callback receiver.

---

## 🛠 Development

```bash
npm install
npm --prefix dashboard install

npm run dev                       # backend hot reload (tsx watch)
npm --prefix dashboard run dev    # frontend dev server (proxies to :9090)

npm run typecheck                 # TypeScript check
npm run build                     # build server (dist/index.js + dist/worker.js) & dashboard
npm test                          # vitest (PG integration tests skip unless DATABASE_URL is set)
```

---

## 🙏 Origin & Acknowledgements

HookRelay originally started as a fork of [`me-npm/hookdash`](https://github.com/me-npm/hookdash) (MIT License, Copyright © 2024 hookdash contributors). Thank you to the original hookdash authors and contributors for the initial webhook gateway foundation.

---

## 🤝 Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).
