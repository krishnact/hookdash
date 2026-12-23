# Security Guide

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md)

hookrelay is built for self-hosting where webhook ingestion must be reachable by external providers while the dashboard, database, and workers stay locked down.

---

## 1. Enable Web UI & API Authentication

Always set **both** `HOOKRELAY_USERNAME` and `HOOKRELAY_PASSWORD` in production (the server refuses to start if only one is set). This account acts as the **environment super-admin** — the only user allowed to manage local DB users (`view`/`admin`) and **SSO / OpenID Connect** providers (**Zitadel**, Authentik, Keycloak, Google, Microsoft, Okta, Auth0, GitLab, generic OIDC). See [Users, Roles & SSO / OIDC](./auth-and-sso.md) for setup guides and the full RBAC matrix.

```env
HOOKRELAY_USERNAME=admin
HOOKRELAY_PASSWORD=<strong-random-64-char-secret>
```

When enabled, session cookies (`hr_session`) or HTTP Basic Auth protect the Dashboard API and **all** `/api/*` endpoints (including `/api/auth-tokens`, `/api/users`, `/api/oidc-providers`, `/api/system/drain`, `/api/system/resume`, `/api/cron-jobs`, `/api/settings/*`, and `/api/diagnostics`).

**Routes that remain public by design:**

- `POST /webhook/:source` — protected by named source auth tokens (when assigned) and/or provider HMAC signature verification
- `GET` / `HEAD` `/healthz`, `/readyz`, `/api/health` — for Caddy / Docker / Kubernetes health probes
- `OPTIONS *` — CORS preflight requests
- `GET` / `HEAD` `/metrics` — requires `HOOKRELAY_METRICS_API_KEY` (`Authorization: Bearer` or `X-API-Key`), unless `HOOKRELAY_METRICS_PUBLIC=true`

---

## 2. Named Source Auth Tokens (Many-to-Many)

In addition to provider HMAC signing secrets, hookrelay supports **named bearer/API auth tokens** managed under **Routing & Automation → Auth Tokens** (or `/api/auth-tokens`):

- **Multiple tokens per source:** Assign separate tokens per client (e.g. `mobile-app`, `web-frontend`) or run two tokens in parallel for zero-downtime key rotation.
- **One token across multiple sources:** Share a single token across several internal sources (e.g. `orders` and `payments`).
- **Hashed-only storage:** Tokens are generated as `hdt_<48 hex chars>` (or custom, min 16 chars) and stored only as **SHA-256 hashes** + a 12-char display prefix. Plaintext values are shown **once** on create/rotate.
- **Accepted headers** on `POST /webhook/:source`:
  - `Authorization: Bearer <token>`
  - `X-API-Key: <token>`
  - `X-HookRelay-Token: <token>`
- **Fail-closed:** Sources with 1+ assigned tokens reject missing, invalid, revoked, or expired tokens with `HTTP 401` **before** writing to the disk spool. Revoking the last assigned token never silently opens the source — unlink all tokens if you intentionally want open access.
- **Optional expiration & rotation:** Set `expires_at` or click **Rotate** to issue a new secret while keeping all source links intact.

---

## 3. Restrict Exposure (Public Ingestion vs Private Admin)

Best practice is to expose **only** `/webhook/*` to the public internet and keep the dashboard, `/api/*`, `/api/system/*`, and `/metrics` restricted to your VPN (Tailscale / WireGuard), office IP allowlist, or SSH tunnel.

See the path-splitting example in [Putting hookrelay Behind Caddy](./deployment-caddy.md#optional-expose-only-webhook-publicly-restrict-dashboardapi-to-vpnlan).

---

## 4. Always Configure Signing Secrets

Never leave both `signing_secret` and auth tokens empty on public-facing sources. Generate unique secrets per source (`openssl rand -hex 32`) and configure the matching secret in Stripe, GitHub, Twilio, Shopify, or your sender. Requests with invalid signatures are rejected before entering PostgreSQL (and moved to `SPOOL_DIR/rejected/`).

---

## 5. Protect Secrets & `.env`

- Keep `.env` out of Git (already listed in `.gitignore`).
- On Linux/macOS, enforce `chmod 600 .env` (`scripts/init-env.sh` does this automatically).
- Use `${ENV_VAR}` references inside `hookrelay.config.yml` rather than hardcoding secrets.

---

## 6. Secure PostgreSQL & Redis for Remote Workers

**Never expose port `5432` (PostgreSQL) or `6379` (Redis) to `0.0.0.0` on the public internet.**

When connecting remote workers (see [Remote Workers](./remote-workers.md)):

- Run them over a private network (**Tailscale**, **WireGuard**, or a private cloud VPC/VLAN).
- Bind PostgreSQL and Redis only to the private/VPN interface IP.
- Restrict inbound `5432` / `6379` via firewall (`ufw` / security groups) strictly to known worker IPs.
- Enable **TLS** on PostgreSQL (`?sslmode=require` or `verify-full`) and Redis (`rediss://` + `requirepass` password).
- Rotate `POSTGRES_PASSWORD` and set a strong Redis password (`--requirepass` + ACLs).

---

## 7. Treat Cron Jobs (`sql` type) as Privileged Access

Cron jobs of type `sql` execute as the restricted PostgreSQL role `hookrelay_cron`. That role can delete rows only from `events`. It cannot drop tables or delete from sources, endpoints, deliveries, users, or other tables. Because SQL jobs can still delete events and abort deliveries:

- Keep Basic Auth enabled with a strong password.
- Restrict dashboard access to trusted operators on a private network/VPN.
- Do not expose `/api/cron-jobs` publicly.
- Optionally set `HOOKRELAY_CRON_PASSWORD` to a dedicated password for `hookrelay_cron`. When unset, the role reuses the `DATABASE_URL` password.
- Copy-paste SQL jobs are in [SQL Cron Job Examples](./cron-sql-examples.md).

---

## 8. Protect Prometheus Metrics

Set `HOOKRELAY_METRICS_API_KEY` and scrape with that key. Leave `HOOKRELAY_METRICS_PUBLIC=false` (default). Dashboard admin credentials cannot scrape `/metrics`. See [Prometheus Metrics](./metrics.md).

---

## 9. Understand Network Binding (`SERVER_BIND_IP`)

In `docker-compose.yml`, hookrelay publishes:

```yaml
ports:
  - "127.0.0.1:${HOOKRELAY_PORT:-9090}:9090"
  - "${SERVER_BIND_IP}:${HOOKRELAY_PORT:-9090}:9090"
```

This prevents accidentally binding `0.0.0.0:9090` on a public VPS. Set `SERVER_BIND_IP` to your VPN/LAN IP (e.g., Tailscale `100.x.y.z`), and put Caddy or Traefik in front for HTTPS.
