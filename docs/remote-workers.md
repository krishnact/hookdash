# Adding Workers on Remote Machines

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Security](./security.md) · [Configuration](./configuration.md)

You can add outgoing webhook delivery workers on **any** extra VPS, bare-metal box, or office server — no shared filesystem required. Remote workers need network access to **PostgreSQL 19** and **Redis** on the primary server.

---

## How Multi-Worker Coordination Works

```mermaid
flowchart LR
  API["API / ingest"] -->|"store events and deliveries"| PG[("PostgreSQL")]
  API -->|"routing cache"| Redis[("Redis")]
  WorkerA["Worker A"] -->|"claim due deliveries"| PG
  WorkerB["Worker B"] -->|"claim due deliveries"| PG
  WorkerC["Remote worker"] -->|"claim due deliveries"| PG
  WorkerA -->|"shared rate limits"| Redis
  WorkerB -->|"shared rate limits"| Redis
  WorkerC -->|"shared rate limits"| Redis
  WorkerA -->|"HTTP delivery"| Dest["Endpoints"]
  WorkerB -->|"HTTP delivery"| Dest
  WorkerC -->|"HTTP delivery"| Dest
```

- **Safe concurrent claiming:** Every worker uses `SELECT ... FOR UPDATE SKIP LOCKED` to atomically claim due deliveries (`locked_by`, `locked_at`). Two workers never send the same webhook twice concurrently.
- **Slow-receiver isolation:** Each worker tracks `inFlightByEndpoint` against `max_in_flight` (default `5` per receiver via `default_max_in_flight`) and excludes saturated endpoint IDs directly in SQL (`NOT (d.endpoint_id = ANY($6::text[]))`) so a slow destination cannot starve healthy receivers.
- **Instant wake-up:** When an API node drains an event into PostgreSQL, it emits `pg_notify('hookrelay_queue_wake', ...)`. All connected local and remote workers wake up immediately (`poll_interval` is only a fallback).
- **Live settings sync:** Updating retry/concurrency settings in the Dashboard emits `pg_notify('hookrelay_settings_updated', ...)` so remote workers reload automatically.
- **Shared rate limits:** Point `REDIS_URL` at the primary Redis instance so per-endpoint rate limits (e.g. `5 / 60s`) are enforced **globally across all machines**. Redis is required.
- **Heartbeats & crash recovery:** Each worker upserts a row in `worker_heartbeats` every 10 seconds (visible in **Operations → Diagnostics → Workers & Spool → Active Worker Pods**). On graceful `SIGTERM`, workers drain in-flight requests and immediately release any remaining locks; if a remote machine dies abruptly, locks older than 5 minutes are reclaimed automatically.

---

## Step 1: Prepare Primary PostgreSQL & Redis

Connect machines over a private overlay network (**Tailscale** or **WireGuard** strongly recommended) or private VPC.

Example assuming the primary server's private/Tailscale IP is `100.64.0.10`:

1. **Expose PG & Redis on the private IP only** (never `0.0.0.0` on a public IP!). In the primary `docker-compose.yml`:
   ```yaml
   postgres:
     ports:
       - "100.64.0.10:5432:5432"

   redis:
     command: ["redis-server", "--appendonly", "yes", "--requirepass", "${REDIS_PASSWORD}"]
     ports:
       - "100.64.0.10:6379:6379"
   ```
2. **Firewall the primary server** to allow `5432` and `6379` **only** from your VPN interface / remote worker IPs:
   ```bash
   sudo ufw allow in on tailscale0 to any port 5432 proto tcp
   sudo ufw allow in on tailscale0 to any port 6379 proto tcp
   ```
3. **Use strong passwords** and (recommended outside a VPN) enable TLS (`?sslmode=require` for PG, `rediss://` for Redis).

---

## Step 2: Run Workers on a Remote Machine

### Method A: Docker Compose on Remote Machine (Recommended)

Create `.env.worker` and `docker-compose.worker.yml` on the remote host:

```env
# .env.worker
DATABASE_URL=postgres://hookrelay:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookrelay
REDIS_URL=redis://:<REDIS_PASSWORD>@100.64.0.10:6379
WORKER_REPLICAS=3
SHUTDOWN_DRAIN_TIMEOUT_MS=30000
```

```yaml
# docker-compose.worker.yml
services:
  worker:
    build:
      context: https://github.com/krishnact/hookrelay.git#main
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

### Method B: Single Docker Container

```bash
docker build -t hookrelay https://github.com/krishnact/hookrelay.git#main

docker run -d \
  --name hookrelay-worker-eu1 \
  --restart unless-stopped \
  --stop-timeout 60 \
  -e DATABASE_URL="postgres://hookrelay:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookrelay" \
  -e REDIS_URL="redis://:<REDIS_PASSWORD>@100.64.0.10:6379" \
  -e WORKER_HEALTH_PORT="9091" \
  -e SHUTDOWN_DRAIN_TIMEOUT_MS="30000" \
  hookrelay node dist/worker.js --id worker-eu1
```

### Method C: Standalone Node.js + `systemd`

On the remote Linux machine:

```bash
git clone https://github.com/krishnact/hookrelay.git /opt/hookrelay
cd /opt/hookrelay
npm ci
npm run build:server
```

Create `/etc/hookrelay-worker.env` (`chmod 600`):

```env
DATABASE_URL=postgres://hookrelay:<POSTGRES_PASSWORD>@100.64.0.10:5432/hookrelay
REDIS_URL=redis://:<REDIS_PASSWORD>@100.64.0.10:6379
WORKER_HEALTH_PORT=9091
SHUTDOWN_DRAIN_TIMEOUT_MS=30000
```

Create `/etc/systemd/system/hookrelay-worker.service`:

```ini
[Unit]
Description=hookrelay remote delivery worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/hookrelay
EnvironmentFile=/etc/hookrelay-worker.env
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
sudo systemctl enable --now hookrelay-worker
sudo systemctl status hookrelay-worker
```

---

## Step 3: Verify, Tune Connections & Scale

1. **Verify registration:** Open the Dashboard → **Operations → Diagnostics → Workers & Spool → Active Worker Pods** to view every remote worker's `worker_id`, `hostname`, `pid`, `in_flight_count / concurrency`, `completed`, `errors`, and heartbeat.
2. **Check worker health probe** (locally or over VPN):
   ```bash
   curl http://127.0.0.1:9091/health   # liveness (200)
   curl http://127.0.0.1:9091/ready    # readiness (200 normally, 503 while draining)
   ```
3. **Budget PostgreSQL connections:** Each worker process opens a `pg.Pool` (`database.pool_size`, default `20`) plus `1` dedicated `LISTEN/NOTIFY` connection.
   - Example: `2 API nodes + 8 remote workers = 10 processes` → up to `~210` connections (above PG's default `max_connections = 100`).
   - Lower `database.pool_size` (e.g. `10`), raise PostgreSQL `max_connections` (`command: ["postgres", "-c", "max_connections=300"]`), or use PgBouncer (note: `LISTEN/NOTIFY` needs a direct/session-mode connection).
4. **Remove a worker cleanly:** Send `SIGTERM` (`docker stop` / `systemctl stop`). The worker flips `/ready` to `503`, stops claiming new deliveries, finishes in-flight requests, deletes its heartbeat row, and releases any remaining locks on timeout.
