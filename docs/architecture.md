# Technical Architecture

[Docs home](./README.md) · [Back to README](../README.md) · [Configuration](./configuration.md) · [API Reference](./api-reference.md)

This guide describes how hookrelay is built, which source files implement each component, how an event moves through the system, and where the current limits are. Feature usage lives in the main [README](../README.md). Day-to-day settings live in [Configuration](./configuration.md).

---

## System overview

hookrelay is an HTTP webhook gateway. Providers POST events to a source. The gateway stores the event, decides which endpoints should receive it, and workers deliver the payload over HTTP.

```mermaid
flowchart TB
  subgraph edge [Edge]
    Proxy["Caddy or Traefik"]
  end

  subgraph control [Control plane]
    API["API webhook intake :9090"]
    Dashboard["Dashboard :9090"]
    Ingest["Ingest service :9092"]
  end

  subgraph data [Data plane]
    PG[("PostgreSQL 19")]
    Redis[("Redis 7")]
    Disk["Disk spool / WAL"]
  end

  subgraph delivery [Delivery]
    Workers["Worker pods"]
    Dest["Destination endpoints"]
  end

  Providers["Webhook providers"] -->|"POST /webhook/:source"| Proxy
  Operators["Operators"] -->|"HTTPS UI and API"| Proxy
  Proxy -->|"webhook requests"| API
  Proxy -->|"webhook requests"| Ingest
  Proxy -->|"dashboard and /api"| Dashboard
  API -->|"incoming webhook payload"| Disk
  Ingest -->|"incoming webhook payload"| Disk
  Disk -->|"drain verified events"| PG
  Dashboard -->|"read and write config, events"| PG
  API -->|"persist events, cron, settings"| PG
  API -->|"routing cache and rate limits"| Redis
  PG -->|"claim due deliveries"| Workers
  Redis -->|"shared rate-limit counters"| Workers
  Workers -->|"HTTP delivery"| Dest
```

| Component | Role |
|---|---|
| API and dashboard | Admin UI, REST API, cron scheduler, optional embedded worker. Only webhook intake writes to the disk spool. |
| Ingest service | Isolated webhook intake and write-ahead log |
| PostgreSQL | Events, deliveries, routing config, users, cron jobs |
| Redis | Routing cache and shared rate limits |
| Workers | Claim due deliveries and POST them to endpoints. When Kafka reply publishing is configured, they also publish the final destination response. |
| Disk spool / WAL | Durable intake when PostgreSQL is slow or unavailable |

A small install can run the API with an embedded worker. A larger install can disable the embedded worker and run ingest plus one or more worker processes.

---

## Components

hookrelay is a Node.js 26 application. The server is built from `src/` into three entry points. The dashboard is a React app in `dashboard/`.

| Build output | Source entry | Started by |
|---|---|---|
| `dist/index.js` | `src/index.ts` | `hookrelay start` or `node dist/index.js start` |
| `dist/ingest.js` | `src/ingest-main.ts` | `hookrelay ingest` or `node dist/ingest.js` |
| `dist/worker.js` | `src/worker-main.ts` | `hookrelay worker` or `node dist/worker.js` |
| `dashboard/dist/` | `dashboard/src/main.tsx` | Served by the API process |

### API and dashboard process

The API process is the control plane. `src/index.ts` parses CLI flags, loads config, and starts the Fastify server. `src/server.ts` opens PostgreSQL and Redis, starts the disk spool, registers webhook and `/api` routes, serves the built dashboard, and exposes `/healthz`, `/readyz`, and `/metrics`.

This process also runs:

- The cron scheduler, unless you split it onto another node
- Retention cleanup for old events
- An optional embedded delivery worker, unless `HOOKRELAY_EMBED_WORKER=false` or `--no-worker` is set

Webhook intake on this process uses the disk spool. Dashboard and `/api` traffic never write webhook payloads to disk.

| Concern | Main files |
|---|---|
| CLI and process start | `src/index.ts` |
| Fastify server, static UI, probes | `src/server.ts` |
| Config from env and YAML | `src/config/loader.ts`, `src/config/schema.ts` |
| REST API routes | `src/api/routes.ts` and the files it registers |
| Dashboard auth and sessions | `src/auth.ts`, `src/api/auth.ts`, `src/api/users.ts` |
| SSO | `src/oidc.ts`, `src/api/oidc.ts` |
| Source tokens | `src/auth-tokens.ts`, `src/api/auth-tokens.ts` |
| Live dashboard updates | `src/api/sse.ts` |
| Health, drain, diagnostics | `src/api/system.ts`, `src/api/diagnostics.ts`, `src/system-state.ts` |
| Cron jobs | `src/cron/scheduler.ts`, `src/api/cron.ts`, `src/cron/sql-guard.ts`, `src/db/cron-role.ts` |
| Retention | `src/db/retention.ts` |
| Metrics | `src/metrics.ts`, `src/metrics-auth.ts` |
| Runtime limits | `src/runtime-limits.ts` |
| Logging | `src/logging.ts` |

### Isolated ingest process

Isolated ingest is a smaller Fastify server that only accepts webhooks. It exists so dashboard queries, backups, and cron work cannot stall `POST /webhook/:source`. `src/ingest-main.ts` verifies tokens and signatures, writes each payload to a segmented write-ahead log, and returns `202 Accepted` after the disk write is verified. It then drains the WAL into PostgreSQL and creates deliveries.

| Concern | Main files |
|---|---|
| Ingest process | `src/ingest-main.ts` |
| Segmented WAL | `src/ingestion/wal.ts` |
| Header and event-type parsing | `src/ingestion/parser.ts` |
| Cached source tokens | `src/ingestion/token-cache.ts`, `src/auth-tokens.ts` |
| Provider signatures | `src/providers/registry.ts` and `src/providers/*.ts` |
| Query string capture | `src/delivery/query-params.ts` |

Do not share one WAL directory across ingest nodes. Each ingest process needs its own directory.

### Webhook intake on the API process

When ingest is not split out, the API process accepts webhooks itself. `src/ingestion/routes.ts` handles `/webhook/:source` and `/webhook/:workspace/:source`. `src/ingestion/spool.ts` writes each payload to disk, verifies the SHA-256, returns `202 Accepted`, and later drains pending files into PostgreSQL.

| Concern | Main files |
|---|---|
| Webhook routes | `src/ingestion/routes.ts` |
| Disk spool | `src/ingestion/spool.ts` |
| Provider signatures | `src/providers/registry.ts` and `src/providers/*.ts` |
| Source tokens | `src/auth-tokens.ts` |

The spool and the WAL store the same kind of envelope: event id, source, headers, query, body, and checksum. The API uses the file spool. Isolated ingest uses the segmented WAL.

### Routing and transforms

After an event is stored, hookrelay decides which endpoints should receive it. `src/routing.ts` loads source-to-router-to-endpoint matches, with a Redis cache. `src/default-router.ts` keeps each workspace default router attached to new sources and endpoints. `src/delivery/router-dispatch.ts` applies router filters and scripts, then creates one delivery row per destination.

Router scripts run first. Endpoint scripts run later, on the worker, just before the HTTP request. Transforms are sandboxed JavaScript with a short timeout.

| Concern | Main files |
|---|---|
| Route lookup and cache | `src/routing.ts` |
| Default router | `src/default-router.ts` |
| Router dispatch and delivery insert | `src/delivery/router-dispatch.ts` |
| Event-type and payload filters | `src/ingestion/parser.ts`, `src/delivery/payload-filter.ts` |
| Transform sandbox | `src/delivery/transform.ts` |
| Transform failure policy | `src/delivery/transform-failure.ts` |
| Header and body templates | `src/delivery/templates.ts` |
| Initial delay | `src/delivery/delay.ts` |

### Delivery workers

A worker claims due deliveries from PostgreSQL with `FOR UPDATE SKIP LOCKED`, applies endpoint transforms and rate limits, sends the HTTP request, and records the attempt. The same `DeliveryWorker` class runs inside the API process or as a standalone pod.

| Concern | Main files |
|---|---|
| Standalone worker process | `src/worker-main.ts` |
| Claim, send, retry, batch | `src/delivery/worker.ts` |
| HTTP client and timeouts | `src/delivery/http-client.ts` |
| Attempt snapshots | `src/delivery/attempt-log.ts` |
| Kafka reply publishing | `src/delivery/kafka-reply.ts`, `src/delivery/kafka-reply-settings.ts` |
| Retry backoff | `src/delivery/retry.ts` |
| Circuit breaker | `src/delivery/circuit-breaker.ts` |
| Shared rate limits | `src/delivery/rate-limiter.ts` |
| Live delivery settings | `src/delivery/settings.ts` |

Standalone workers expose an optional health port, default `9091` in Compose.

### Dashboard

The dashboard is a React 19 single-page app. The API serves `dashboard/dist` after `npm run build:dashboard`. In development, Vite serves the UI on port 3000 and proxies `/api` to the backend.

| Concern | Main files |
|---|---|
| App boot | `dashboard/src/main.tsx` |
| Pages, workspace, live updates | `dashboard/src/App.tsx`, `dashboard/src/utils/router.ts` |
| API and SSE client | `dashboard/src/api/client.ts` |
| Event log and event detail | `dashboard/src/components/EventList.tsx`, `EventDetail.tsx` |
| Timeline, input, transform, attempts | `EventTimeline.tsx`, `EventInputDetails.tsx`, `EventTransformationDetails.tsx`, `EventAttemptsDetails.tsx` |
| Sources, routers, endpoints | `SourceList.tsx`, `RouterList.tsx`, `EndpointList.tsx` and their form components |
| Cron, analytics, diagnostics | `CronJobs.tsx`, `Analytics.tsx`, `Diagnostics.tsx` |
| Settings, Platform & Site Admin | `SettingsPage.tsx`, `OrganizationSettings.tsx`, `PlatformSettings.tsx`, `SiteAdminConsole.tsx`, `UserManagement.tsx`, `OidcProvidersSettings.tsx`, `AuthTokens.tsx` |

### PostgreSQL

PostgreSQL is the system of record. `src/db/connection.ts` opens the pool, applies `src/db/schema.ts` on startup, and seeds optional YAML config. Events, deliveries, attempts, routing, users, cron jobs, and settings all live here.

| Table group | Tables |
|---|---|
| Routing | `workspaces`, `sources`, `routers`, `router_sources`, `router_endpoints`, `endpoints` |
| Traffic | `events`, `deliveries`, `delivery_attempts`, `router_dedupe_keys` |
| Operations | `settings`, `cron_jobs`, `cron_runs`, `worker_heartbeats`, `kafka_reply_outbox` |
| Access | `organizations`, `users`, `user_sessions`, `organization_memberships`, `organization_invitations`, `organization_pool_subscriptions`, `audit_logs`, `oidc_providers`, `user_identities`, `auth_tokens`, `source_auth_tokens` |

SQL cron jobs use a separate role, `hookrelay_cron`, created by `src/db/cron-role.ts`. That role can delete only from `events`.

### Redis

`src/redis.ts` opens the shared Redis client. Redis holds the routing cache used by `src/routing.ts` and the rate-limit counters used by `src/delivery/rate-limiter.ts`. Delivery workers on different machines share those counters, so a destination rate limit is global rather than per process.

### Shared types and config

`src/types/index.ts` holds the TypeScript models for workspaces, sources, endpoints, events, and deliveries. `src/workspaces.ts` resolves the active workspace from the request. `src/artifact-lock.ts` implements lock and temporary unlock for sources, routers, and endpoints. `examples/hookrelay.config.example.yml` shows the optional declarative config that `src/config/loader.ts` can seed on startup.

---

## Event lifecycle

An event is accepted only after it is stored durably. Routing and delivery happen after that acknowledgement.

```mermaid
sequenceDiagram
  participant P as Provider
  participant I as Ingest
  participant D as Disk
  participant DB as PostgreSQL
  participant W as Worker
  participant E as Endpoint

  P->>I: POST /webhook/:source
  I->>I: Check token, signature, drain mode
  I->>D: Write and verify payload
  I-->>P: 202 Accepted
  D->>DB: Persist event
  DB->>DB: Create deliveries from routers
  W->>DB: Claim due delivery
  W->>E: HTTP request
  E-->>W: Status and body
  W->>DB: Record attempt and next state
```

### Intake

1. The request hits `/webhook/:source` or `/webhook/:workspace/:source`. On the API process this is `src/ingestion/routes.ts`. On isolated ingest this is `src/ingest-main.ts`.
2. Linked source tokens and provider signatures are checked in `src/auth-tokens.ts` and `src/providers/`.
3. The payload is written to disk and verified: `src/ingestion/spool.ts` on the API process, `src/ingestion/wal.ts` on isolated ingest.
4. The caller receives `202 Accepted`.
5. The event is inserted into PostgreSQL and matched to routers by `src/routing.ts` and `src/delivery/router-dispatch.ts`.

If PostgreSQL is unavailable, the disk copy remains until a later drain succeeds.

### Routing

```mermaid
flowchart LR
  Source["Source"] -->|"accepted event"| Router["Router"]
  Router -->|"matched routes"| Filter["Event filter"]
  Filter -->|"event type allowed"| Transform["Router transform"]
  Transform -->|"routed payload"| Endpoint["Endpoint"]
  Endpoint -->|"destination settings"| Settings["Timeout, retry, rate limit"]
  Settings -->|"ready to send"| EndpointTransform["Endpoint transform"]
  EndpointTransform -->|"final request"| Delivery["HTTP delivery"]
```

- A workspace has a default router. New sources and endpoints join it automatically.
- A router can attach many sources and many endpoints.
- Router scripts run first. Endpoint scripts run second.
- A transform can drop the event, change the payload, delay delivery, or limit retries.

### Delivery states

```mermaid
stateDiagram-v2
  [*] --> pending: delivery created
  pending --> success: 2xx response
  pending --> retrying: retryable failure
  pending --> transform_failed: transform throws and policy is park
  retrying --> success: later attempt succeeds
  retrying --> retrying: more retries remain
  retrying --> dead: retries exhausted
  pending --> dead: cancelled or aborted
  retrying --> dead: cancelled or aborted
  transform_failed --> pending: reprocess after fix
  success --> [*]: delivery complete
  dead --> pending: replay
```

| Status | Meaning |
|---|---|
| `pending` | Waiting for the first or next eligible attempt |
| `retrying` | A previous attempt failed and a retry is scheduled |
| `success` | The endpoint returned a successful response |
| `failed` | The last attempt failed; a retry may still be pending in list views |
| `dead` | Retries are exhausted, or an operator aborted the delivery |
| `transform_failed` | A transform threw and the failure policy parked the payload |

Each HTTP try is stored as a delivery attempt with request and response snapshots. If the endpoint has `kafka_reply_topic` and Kafka reply publishing is enabled in **Platform Settings → Kafka Reply** or by `HOOKRELAY_KAFKA_BROKERS`, the worker publishes the final `success` or `dead` response to that topic, keyed by `event_id`.

---

## Delivery behavior

Workers in `src/delivery/worker.ts` claim due rows with `FOR UPDATE SKIP LOCKED`, so two workers do not send the same delivery at the same time. `src/delivery/http-client.ts` sends the request. `src/delivery/attempt-log.ts` stores the request and response snapshot.

```mermaid
flowchart TD
  Due["Due pending or retrying delivery"] -->|"evaluate destination"| Active{"Endpoint active?"}
  Active -->|"no"| Wait["Leave queued"]
  Active -->|"yes"| Circuit{"Circuit open?"}
  Circuit -->|"yes"| Wait
  Circuit -->|"no"| Cap{"In-flight cap reached?"}
  Cap -->|"yes"| Wait
  Cap -->|"no"| Send["POST or GET destination"]
  Send -->|"endpoint response"| Ok{"Success?"}
  Ok -->|"yes"| Success["Mark success"]
  Ok -->|"no"| Retry{"Retries left?"}
  Retry -->|"yes"| Backoff["Schedule retry with backoff"]
  Retry -->|"no"| Dead["Mark dead"]
```

Default retry delays grow from about 1 second to about 2 minutes across 8 attempts. After the last retry, the delivery becomes dead letter and can be replayed.

Other delivery controls:

- Per-endpoint and per-source rate limits, shared through Redis
- Per-endpoint in-flight caps, default 5
- FIFO, LIFO, or random queue drain
- Optional batching
- Circuit breaker after repeated destination failures

Rate-limited deliveries and transform-dropped events do not count as failures.

---

## Data model

```mermaid
erDiagram
  WORKSPACES ||--o{ SOURCES : contains
  WORKSPACES ||--o{ ENDPOINTS : contains
  WORKSPACES ||--o{ ROUTERS : contains
  WORKSPACES ||--o{ EVENTS : contains
  SOURCES ||--o{ EVENTS : receives
  ROUTERS ||--o{ ROUTER_SOURCES : maps
  ROUTERS ||--o{ ROUTER_ENDPOINTS : maps
  SOURCES ||--o{ ROUTER_SOURCES : mapped
  ENDPOINTS ||--o{ ROUTER_ENDPOINTS : mapped
  EVENTS ||--o{ DELIVERIES : fans_out
  ROUTERS ||--o{ DELIVERIES : creates
  ENDPOINTS ||--o{ DELIVERIES : receives
  DELIVERIES ||--o{ DELIVERY_ATTEMPTS : records
```

Events keep the original headers, query string, and body. Deliveries keep the routed payload, status, and last error. Attempt rows keep the exact request and response for later inspection.

Default retention is 30 days. Dead-letter events are kept unless that setting is turned off.

---

## Processes and ports

| Process | Default port | Purpose | Entry |
|---|---|---|---|
| API and dashboard | 9090 | UI, REST API, cron, optional worker | `src/index.ts` → `dist/index.js` |
| Ingest | 9092 | Webhook intake only | `src/ingest-main.ts` → `dist/ingest.js` |
| Worker health | 9091 | Worker diagnostics | `src/worker-main.ts` → `dist/worker.js` |

Useful probes:

- `/healthz` — process is alive
- `/readyz` — ready to accept traffic
- `/api/health` — PostgreSQL, Redis, and spool checks
- `/metrics` — Prometheus scrape on the API process, authenticated with `HOOKRELAY_METRICS_API_KEY`

Drain mode makes ingest and readiness return `503` so a load balancer can stop sending traffic while in-flight work finishes.

---

## Security model

```mermaid
flowchart LR
  Public["Public internet"] -->|"webhook POST"| IngestPath["/webhook/*"]
  Private["VPN or private network"] -->|"operator access"| Dashboard["Dashboard and /api/*"]
  IngestPath -->|"verify caller"| Tokens["Source tokens and signatures"]
  Dashboard -->|"require login"| Auth["Session, Basic Auth, or SSO"]
```

- Ingest can be public. The dashboard, API, database, and Redis should stay private.
- Source tokens are stored as hashes.
- Dashboard access can use the environment admin, local users, or OIDC.
- Operators can view and operate events. Admins can change routing, cron, and settings.
- Locked sources, routers, and endpoints reject edits with HTTP 423 until temporarily unlocked.
- SQL cron jobs run as `hookrelay_cron` and may delete only from `events`.

See [Security](./security.md) and [Users, roles & SSO](./auth-and-sso.md).

---

## Limitations

| Area | Current limit |
|---|---|
| Protocols | HTTP intake and HTTP delivery. Optional Kafka reply publishing can emit the destination response after the final attempt. Other broker traffic still uses a bridge. |
| Dependencies | PostgreSQL 19 and Redis 7 are required. Redis is required for routing cache and rate limits. |
| Runtime | Node.js 26 or newer. |
| Delivery guarantee | At-least-once. A destination can receive the same event more than once after a timeout or retry. |
| Cron | Schedules run in UTC. SQL jobs cannot delete from tables other than `events`. |
| Backup | Configuration backup does not export delivered events. |
| Auth default | If no environment admin, local users, or SSO providers exist, dashboard auth stays off. |
| Schema changes | The schema is applied on startup with `IF NOT EXISTS`. Breaking schema changes may require a fresh database. |
| Transform language | Transforms are sandboxed JavaScript, not arbitrary host access. |
| Multi-node ingest | Isolated ingest uses its own WAL directory. Do not share that directory across ingest nodes. |

---

## Related guides

- [Configuration](./configuration.md) for environment variables and runtime limits
- [Remote workers](./remote-workers.md) for scale-out delivery
- [Caddy](./deployment-caddy.md) and [Dokploy](./deployment-dokploy.md) for HTTPS deployment
- [Use cases](./use-cases.md) for App X synchronous POST and other distinguishing workflows
- [Event brokers](./event-brokers.md) for non-HTTP sources and destinations
- [SQL cron examples](./cron-sql-examples.md) for scheduled maintenance
- [Prometheus metrics](./metrics.md) for scrape setup and the metric catalog
