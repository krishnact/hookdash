# hookrelay

**A self-hosted webhook gateway for receiving, routing, transforming, and delivering events to your applications.**

hookrelay sits between webhook providers and your services. It accepts incoming events, stores them safely, applies your routing and transform rules, and delivers them with retries, rate limits, and a live dashboard.

[![CI](https://img.shields.io/github/actions/workflow/status/krishnact/hookrelay/ci.yml?branch=main&label=CI)](https://github.com/krishnact/hookrelay/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/krishnact/hookrelay?display_name=tag)](https://github.com/krishnact/hookrelay/releases/latest)
[![Node.js 26+](https://img.shields.io/badge/Node.js-26%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Features](#features) · [Where it stands out](#where-hookrelay-stands-out) · [Quick Start](#quick-start) · [Documentation](#documentation) · [Technical Guide](./docs/architecture.md)

---

## What you can do with hookrelay

- Accept webhooks from Stripe, GitHub, Twilio, Shopify, or any generic HTTP sender, including GET postbacks
- Route one source to many destinations, or many sources to one destination
- Let a router script choose which endpoints receive each event
- Filter and reshape payloads before they leave the gateway
- Deliver with GET or POST, and keep the original query string
- Retry failed deliveries and inspect every attempt in the dashboard
- Optionally publish each endpoint’s final HTTP response to a Kafka topic
- Protect sources with signatures and named access tokens
- Operate the gateway from a web UI, API, or scheduled jobs

```mermaid
flowchart LR
  Providers["Webhook providers"] -->|"incoming webhooks"| Gateway["hookrelay"]
  Gateway -->|"routed deliveries"| Apps["Your applications"]
  Operators["Operators"] -->|"manage and inspect"| Dashboard["Dashboard"]
  Dashboard -->|"configure and monitor"| Gateway
```

---

## Features

### Reliable intake
Incoming webhooks are accepted only after they are stored durably. If the database is briefly unavailable, events wait on disk and are processed when the system recovers.

### Flexible routing
Sources receive events. Routers decide which endpoints should get them. One workspace can fan out, join, or map many sources to many destinations. A router transform can include or exclude destinations for a single event, so a sale can go to an audit service and a buyer while test traffic stays on the audit path.

### Transforms and filters
Router and endpoint scripts can drop events, rewrite payloads, delay delivery, cap retries, or deduplicate. If a transform fails, you can park the event or pass it through unchanged, then reprocess it after the script is fixed.

### Delivery control
Each destination can have its own timeout, retry policy, rate limit, batch size, in-flight cap, and FIFO, LIFO, or random queue order. Slow receivers are isolated so they do not stall healthy ones. Failed deliveries retry automatically and can be replayed from the dashboard.

### Visibility
The dashboard shows the event log, a per-event timeline, input and transform details, delivery attempts, analytics, and diagnostics. Live updates can be paused while you inspect a problem.

### Access and safety
Sources can require provider signatures and named tokens. The dashboard supports local users, roles, and SSO. Critical sources, routers, and endpoints can be locked to prevent accidental edits.

### Operations
Export and import configuration, back up the gateway, run HTTP, webhook, or SQL cron jobs, and drain traffic for maintenance. SQL cron jobs can delete only from the events table, so cleanup rules can keep failed events for investigation.

### Scale-out
Run a single node for a small install, or split ingest, dashboard, and delivery workers across machines. Each ingest node keeps its own write-ahead log. Extra workers claim from the shared PostgreSQL queue.

---

## Where hookrelay stands out

These are the operating controls that matter most when one source feeds receivers with different latency, method, and freshness needs. A fuller comparison with other self-hosted gateways is in [HookRelay Comparison](./docs/HookRelay-Comparison.md).

| Strength | What you get |
|---|---|
| **GET and POST in both directions** | Named sources can accept GET or POST and keep the original query string. Each destination can send GET or POST, including a bodyless GET to a tracking URL. |
| **Router chooses destinations per event** | One router script can return `include_endpoints` or `exclude_endpoints` for that event, using endpoint ID, name, or URL. |
| **Per-endpoint concurrency and queue order** | Each destination can set its own in-flight limit and drain as FIFO, LIFO, or random. A slow partner can stay at a few concurrent requests while a faster internal service uses more slots. |
| **Durable intake before the database** | An event is acknowledged only after it is stored on disk. If PostgreSQL is briefly unavailable, the local spool or WAL keeps the payload until drain succeeds. |
| **Independent ingest and delivery scale** | Add ingest nodes behind a load balancer, each with its own WAL directory, and add remote workers when receivers are slow. Redis shares routing state and rate counters. |
| **Scheduled cleanup and callbacks** | Administrators can schedule restricted SQL cleanup plus HTTP or webhook jobs in the same application, with UTC schedules and PostgreSQL claim locks across API replicas. |
| **Transform failure recovery** | Park events when a script throws, fix the script, and reprocess them without asking the sender to resubmit. |
| **Kafka reply publishing** | After the final HTTP attempt, publish the destination response to a per-endpoint Kafka topic so a front-end app can wait, correlate by `event_id`, and answer its caller. |

Worked scenarios for these controls, including the App X synchronous POST flow, are in [Use cases](./docs/use-cases.md).

---

## Quick Start

### Docker Compose (recommended)

```bash
git clone https://github.com/krishnact/hookrelay.git
cd hookrelay

# Create .env and local data folders
sh scripts/init-env.sh           # Linux / macOS
# .\scripts\init-env.ps1         # Windows (PowerShell)

# Set SERVER_BIND_IP in .env to your LAN, VPN, or Tailscale IP
docker compose up -d
```

Open `http://127.0.0.1:9090` and sign in with `HOOKRELAY_USERNAME` and `HOOKRELAY_PASSWORD` from `.env`.

To send a counted test pass after the stack is up:

```bash
bash examples/exampleTest/run-docker.sh --prepare --set set-basic --duration 20 --rate 2
```

### Standalone Node.js

Requires Node.js 26+, PostgreSQL 19, and Redis 7.

```bash
npm ci && npm run build:server
npm --prefix dashboard ci && npm --prefix dashboard run build

export DATABASE_URL="postgres://hookrelay:your-password@127.0.0.1:5432/hookrelay"
export REDIS_URL="redis://127.0.0.1:6379"
node dist/index.js init
node dist/index.js start
```

---

## Documentation

| Guide | What's inside |
|---|---|
| [Documentation home](./docs/README.md) | Index of every guide |
| [Technical architecture](./docs/architecture.md) | Components, main source files, event lifecycle, delivery states, and limitations |
| [Configuration & backups](./docs/configuration.md) | Environment variables, live limits, optional YAML, backup and restore |
| [Security guide](./docs/security.md) | Dashboard auth, source tokens, signing secrets, network hardening |
| [Users, roles & SSO](./docs/auth-and-sso.md) | Local users, roles, and OpenID Connect setup |
| [Caddy deployment](./docs/deployment-caddy.md) | HTTPS, health checks, and load balancing |
| [Dokploy deployment](./docs/deployment-dokploy.md) | Compose and managed database setups |
| [Remote workers](./docs/remote-workers.md) | Extra delivery workers on other machines |
| [Event brokers](./docs/event-brokers.md) | Kafka, RabbitMQ, similar bridges, and Kafka reply publishing |
| [API reference](./docs/api-reference.md) | Ingestion, events, routing, auth, and metrics |
| [SQL cron examples](./docs/cron-sql-examples.md) | Scheduled endpoint, cleanup, and abort jobs |
| [Cron, retries & troubleshooting](./docs/cron-and-troubleshooting.md) | Retry timing, circuit breaker, and common fixes |
| [Prometheus metrics](./docs/metrics.md) | Scrape key, metric catalog, and alert rules |
| [HookRelay comparison](./docs/HookRelay-Comparison.md) | Where hookrelay stands out against other self-hosted gateways |
| [Use cases](./docs/use-cases.md) | App X synchronous POST and other distinguishing workflows |

---

## Examples

- [Importable example sets](./examples/import/README.md) for fan-out, join, transform, and delivery patterns
- [Docker tester](./examples/exampleTest/run-docker.sh) that imports a set, sends payloads, and reports counts
- [Stress test](./examples/stressTest/README.md) for load and latency checks

---

## Development

```bash
npm install
npm --prefix dashboard install
npm run dev
npm --prefix dashboard run dev
npm test
```

---

## Origin and license

hookrelay started as a fork of [`me-npm/hookdash`](https://github.com/me-npm/hookdash). Thank you to the original authors.

Contributions are welcome. Licensed under [MIT](LICENSE).
