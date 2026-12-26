# Cron Jobs, Retry Strategy & Troubleshooting

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [SQL Cron Examples](./cron-sql-examples.md) · [API Reference](./api-reference.md)

---

## Example SQL Cron Jobs

All cron schedules run in **UTC** (15s scheduler tick on API nodes, coordinated across replicas via `FOR UPDATE SKIP LOCKED`). Always keep `d.locked_at IS NULL` so actively in-flight worker deliveries are never disturbed.

SQL cron jobs run as the restricted PostgreSQL role `hookrelay_cron` and may `DELETE` only from `events`. Copy-paste jobs for endpoint hours, queue cleanup, failed-event deletion, and aborting yesterday’s deliveries are in [SQL Cron Job Examples](./cron-sql-examples.md).

### 1. Clear all pending events that arrived yesterday (UTC)

- **Job Name:** `clear-yesterdays-pending-events`
- **Schedule (UTC):** `5 0 * * *` *(daily at 00:05 UTC)*
- **Action Type:** `PostgreSQL Script (SQL)`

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

### 2. Clear all pending events older than 90 minutes

- **Job Name:** `clear-pending-older-than-90m`
- **Schedule (UTC):** `*/15 * * * *` *(every 15 minutes)*
- **Action Type:** `PostgreSQL Script (SQL)`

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

### Useful Variations

- **Keep event payloads (abort deliveries only):**
  ```sql
  UPDATE deliveries d
  SET status = 'dead',
      next_retry_at = NULL,
      last_error = 'Aborted by cron',
      completed_at = NOW()
  FROM events e
  WHERE d.event_id = e.id
    AND d.status = 'pending'
    AND d.locked_at IS NULL
    AND e.received_at < NOW() - INTERVAL '90 minutes';
  ```
- **Archive as `dead` instead of deleting (allows later replay):**
  ```sql
  UPDATE deliveries d
  SET status = 'dead',
      next_retry_at = NULL,
      last_error = 'Expired by cron',
      completed_at = NOW()
  FROM events e
  WHERE d.event_id = e.id
    AND d.status = 'pending'
    AND d.locked_at IS NULL
    AND e.received_at < NOW() - INTERVAL '90 minutes';
  ```
- **Include retrying rows:** Replace `d.status = 'pending'` with `d.status IN ('pending', 'retrying')` (and `d.status <> 'pending'` with `d.status NOT IN ('pending', 'retrying')`).
- **Local timezone for "yesterday":** Replace `'UTC'` with an IANA zone (e.g. `'America/New_York'`) and wrap back with `AT TIME ZONE 'America/New_York'`:
  ```sql
  AND e.received_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/New_York') - INTERVAL '1 day') AT TIME ZONE 'America/New_York'
  AND e.received_at <   date_trunc('day', NOW() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York'
  ```

### How to Configure in the Dashboard

1. Open **Routing & Automation → Cron Jobs**.
2. Enter **Job Name**, **Schedule (UTC)** (verify the `Next:` preview), and select **PostgreSQL Script (SQL)**.
3. Paste the SQL above and click **Create Cron Job**.
4. Click **Run (`▶`)** to test immediately and verify `COMMAND (N rows)` in **Run History** before leaving it enabled.

> **Dry-run first:** Replace `DELETE FROM events e` with `SELECT COUNT(*)` in `psql` to preview how many rows match before enabling deletion.

---

## Retry Strategy & Circuit Breaker

hookrelay uses **exponential backoff with jitter** (all parameters configurable in **Administration → Platform Settings** or YAML):

```mermaid
flowchart LR
  Attempt["Failed attempt"] -->|"check retry budget"| Retry{"Retries left?"}
  Retry -->|"yes"| Wait["Wait with backoff and jitter"]
  Wait -->|"retry delivery"| Attempt
  Retry -->|"no"| Dead["Dead letter"]
  Dead -->|"operator action"| Replay["Replay from dashboard"]
```


| Attempt | Approx. Delay (default) |
|---|---|
| 1 | ~1s |
| 2 | ~2s |
| 3 | ~4s |
| 4 | ~8s |
| 5 | ~16s |
| 6 | ~32s |
| 7 | ~1 min |
| 8 | ~2 min |

After exceeding `default_max_retries` (default `8`), deliveries move to the **dead letter queue** and can be replayed from the dashboard.

- **Rate-limited deliveries** and **transform-dropped events** do **not** count as failures, do **not** consume retry attempts, and do **not** open the circuit breaker.
- **Transform Failed** deliveries are parked until the transform is fixed and **Reprocess Transform Failed** is clicked. Original timestamps are kept.
- **Circuit Breaker:** After `5` consecutive delivery failures (default), the endpoint circuit opens for `60s`, then probes half-open with a single request.
- **Per-Receiver In-Flight Cap:** `default_max_in_flight` (default `5`, override per endpoint) prevents a slow receiver from saturating all worker slots.

---

## Troubleshooting

| Symptom | Cause / Fix |
|---|---|
| `hookrelay.config.yml` mount error (`Is a directory`) | Only happens if you uncommented the optional YAML mount in `docker-compose.yml` before creating the file. Remove the directory (`rm -rf hookrelay.config.yml`) and copy `examples/hookrelay.config.example.yml`, or keep the mount commented out. |
| PostgreSQL 19 fails to start with mount errors | Mount `${DATA_DIR}/postgres:/var/lib/postgresql` (PG 19 requires mounting `/var/lib/postgresql`, **not** `/var/lib/postgresql/data`). |
| `Both HOOKRELAY_USERNAME and HOOKRELAY_PASSWORD must be set` | Set both env vars, or leave both blank to disable Basic Auth. |
| `401 Unauthorized` on `POST /webhook/:source` | Source has 1+ assigned tokens in **Auth Tokens**. Pass an enabled, non-expired token via `Authorization: Bearer`, `X-API-Key`, or `X-HookRelay-Token`. |
| Events stuck in `pending` with 0 deliveries | Open **Operations → Diagnostics**: check `Active Worker Pods`, disabled endpoint (`active = 0`), circuit-open, `In-flight cap`, or deferred timer. Click **Wake Worker** or **Release Deferred**. |
| Deliveries show **Transform Failed** | The router or endpoint transform threw. Fix the script, then click **Reprocess Transform Failed**. Original timestamps are kept. To skip a broken transform instead, set the failure policy to passthrough. |
| One slow receiver delays healthy receivers | Lower **Max In-Flight Requests** on the slow endpoint (or lower `default_max_in_flight` in **Platform Settings → Worker & Circuit**). |
| `spool.pending_files` growing | PostgreSQL is unreachable or in maintenance. Events are **safe on disk**; check **Diagnostics → Workers & Spool** `last_drain_error` and restore PG connectivity. |
| Rate limiter shows `Redis offline` or `/readyz` returns `503` | Redis is required. Verify `REDIS_URL` / `redis.url` and Redis health. Rate limiting and the routing cache stop until Redis recovers. |
| Remote worker fails with `too many clients already` | Lower `database.pool_size` per worker or raise PostgreSQL `max_connections`. |
| Dashboard shows no live updates behind Caddy | Add `flush_interval -1` inside Caddy's `reverse_proxy` block so SSE `/api/stream` is not buffered. |
| Copy button fails over `http://` LAN IP | Uses an automatic offscreen textarea fallback; HTTPS (via Caddy/Dokploy) also enables native `navigator.clipboard`. |
| Need to probe a service from inside Docker | The Compose images include `curl`. Example: `docker compose exec hookrelay curl -sS http://127.0.0.1:9090/readyz` or `docker compose exec ingest curl -sS http://127.0.0.1:9092/healthz`. |
