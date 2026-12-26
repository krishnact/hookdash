# hookrelay documentation

[Back to README](../README.md)

Use this index to find the right guide. The main README describes product features. The technical architecture guide describes how the system works.

## Start here

| Guide | Audience |
|---|---|
| [Technical architecture](./architecture.md) | Components, main source files, event lifecycle, delivery states, limitations |
| [Multi-organization & common pool](./multi-organization.md) | Organizations, workspaces, roles, impersonation, invitations, SMTP, VM pools, common pool routing, and collision prevention |
| [Configuration & backups](./configuration.md) | Install settings, live limits, backup and restore |
| [Security guide](./security.md) | Auth, tokens, signatures, network exposure |
| [API reference](./api-reference.md) | HTTP endpoints for ingest, events, and administration |
| [HookRelay comparison](./HookRelay-Comparison.md) | Where hookrelay stands out against other self-hosted gateways |
| [Use cases](./use-cases.md) | App X synchronous POST, and scenarios for HookRelay’s distinguishing features |

## Operate

| Guide | Audience |
|---|---|
| [Users, roles & SSO](./auth-and-sso.md) | Local accounts and OpenID Connect |
| [SQL cron examples](./cron-sql-examples.md) | Scheduled endpoint, cleanup, and abort jobs |
| [Cron, retries & troubleshooting](./cron-and-troubleshooting.md) | Retry timing and common failures |
| [Prometheus metrics](./metrics.md) | Scrape key, metric catalog, and alert rules |

## Deploy

| Guide | Audience |
|---|---|
| [Caddy](./deployment-caddy.md) | HTTPS and load balancing |
| [Dokploy](./deployment-dokploy.md) | Dokploy Compose and managed services |
| [Remote workers](./remote-workers.md) | Extra delivery capacity on other machines |
| [Event brokers](./event-brokers.md) | Kafka, RabbitMQ, similar bridges, and Kafka reply publishing |
