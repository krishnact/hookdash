# Deploying in Dokploy

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Configuration](./configuration.md) · [Security](./security.md)

[Dokploy](https://dokploy.com) manages Docker Compose stacks, standalone Dockerfile apps, PostgreSQL, Redis, and Traefik HTTPS routing automatically.

---

## Option A: Docker Compose Stack in Dokploy (Recommended)

> **Important Dokploy port note:** The default `docker-compose.yml` binds host ports using `${SERVER_BIND_IP}:9090:9090` for bare-metal security. Inside Dokploy, Traefik routes traffic directly over Docker's internal network to container port `9090` — so **omit the `ports:` section** using the Dokploy-ready compose snippet below.

1. **Create a Project** in Dokploy → **Create Service** → **Compose**.
2. Set **Provider** to **Raw** (or **Git** with a Dokploy-specific compose file):

```yaml
services:
  postgres:
    build:
      context: ./docker
      dockerfile: postgres.Dockerfile
    image: hookrelay-postgres:19
    environment:
      POSTGRES_USER: ${POSTGRES_USER:-hookrelay}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB:-hookrelay}
    volumes:
      - ../files/data/postgres:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER:-hookrelay} -d $${POSTGRES_DB:-hookrelay}"]
      interval: 5s
      timeout: 5s
      retries: 10
    restart: unless-stopped

  redis:
    build:
      context: ./docker
      dockerfile: redis.Dockerfile
    image: hookrelay-redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - ../files/data/redis:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5
    restart: unless-stopped

  hookrelay:
    build:
      context: https://github.com/krishnact/hookrelay.git#main
      dockerfile: Dockerfile
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-hookrelay}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-hookrelay}
      REDIS_URL: redis://redis:6379
      HOOKRELAY_EMBED_WORKER: "false"
      SPOOL_DIR: /app/spool
      WAL_DIR: /app/wal
      HOOKRELAY_USERNAME: ${HOOKRELAY_USERNAME:-admin}
      HOOKRELAY_PASSWORD: ${HOOKRELAY_PASSWORD:?Set HOOKRELAY_PASSWORD}
      HOOKRELAY_METRICS_PUBLIC: "false"
      HOOKRELAY_METRICS_API_KEY: ${HOOKRELAY_METRICS_API_KEY:?Set HOOKRELAY_METRICS_API_KEY}
      SHUTDOWN_PRE_STOP_MS: "3000"
      SHUTDOWN_DRAIN_TIMEOUT_MS: "30000"
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    volumes:
      - ../files/data/spool:/app/spool
      - ../files/data/wal:/app/wal:ro
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:9090/readyz >/dev/null || exit 1"]
      interval: 10s
      timeout: 3s
      retries: 5
      start_period: 15s
    stop_grace_period: 60s
    restart: unless-stopped

  worker:
    build:
      context: https://github.com/krishnact/hookrelay.git#main
      dockerfile: Dockerfile
    command: ["node", "dist/worker.js"]
    environment:
      DATABASE_URL: postgres://${POSTGRES_USER:-hookrelay}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-hookrelay}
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

3. **Environment tab** in Dokploy — set your generated secrets (`openssl rand -hex 32`):
   ```env
   POSTGRES_USER=hookrelay
   POSTGRES_PASSWORD=<generate-64-char-hex>
   POSTGRES_DB=hookrelay
   HOOKRELAY_USERNAME=admin
   HOOKRELAY_PASSWORD=<generate-64-char-hex>
   HOOKRELAY_METRICS_API_KEY=<generate-64-char-hex>
   WORKER_REPLICAS=2
   ```
   > **Tip:** You don't need `hookrelay.config.yml` — manage sources, auth tokens, endpoints, retry policy, retention, and cron jobs directly in the Web UI.

4. **Domains tab** in Dokploy:
   - Click **Add Domain**
   - **Service Name:** `hookrelay`
   - **Host:** `hooks.example.com`
   - **Container Port:** `9090`
   - **HTTPS:** Enabled (`Let's Encrypt`)
   - Note: `postgres`, `redis`, and `worker` do **not** get public domains.

5. **Optional `hookrelay.config.yml` mount:** Go to **Advanced → Mounts → File Mount**, set file path to `/app/hookrelay.config.yml`, and paste your YAML content.

6. Click **Deploy** and verify:
   - `https://hooks.example.com/healthz` → `200 {"status":"alive"...}`
   - `https://hooks.example.com/readyz` → `200 {"status":"ok","ready":true...}`
   - `https://hooks.example.com` → prompts for Basic Auth, opens Dashboard
   - **Operations → Diagnostics → Workers & Spool → Active Worker Pods** → shows your 2 worker replicas online

---

## Option B: Separate Services (Managed PG/Redis + App + Worker)

Use this layout if you want independent deploys, separate scaling sliders, or Dokploy-managed database backups:

1. **Create PostgreSQL service** (prefer image `postgres:19`) and copy its **Internal Connection URL**.
2. **Create Redis service** and copy its **Internal Connection URL**.
3. **Create hookrelay API Application**:
   - **Source:** GitHub → `krishnact/hookrelay`, branch `main`
   - **Build Type:** `Dockerfile` (path: `Dockerfile`)
   - **Environment:**
     ```env
     DATABASE_URL=<internal-postgres-url>
     REDIS_URL=<internal-redis-url>
     HOOKRELAY_EMBED_WORKER=false
     SPOOL_DIR=/app/spool
     HOOKRELAY_USERNAME=admin
     HOOKRELAY_PASSWORD=<strong-password>
     SHUTDOWN_PRE_STOP_MS=3000
     SHUTDOWN_DRAIN_TIMEOUT_MS=30000
     ```
   - **Mounts:** Add a Bind/Volume mount at `/app/spool` so spooled webhooks survive container redeploys.
   - **Domains:** Add `hooks.example.com` → port `9090` → HTTPS On.
   - **Deploy** the API app.
4. **Create hookrelay Worker Application** (for scalable delivery pods):
   - **Source:** Same repo (`krishnact/hookrelay`, branch `main`)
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
   - **Scale:** Set replicas to `2`, `5`, or whatever throughput you need.

> **Multiple API replicas in Dokploy?** Each API replica must have its **own** local `/app/spool` mount (never share one spool folder across replicas).
