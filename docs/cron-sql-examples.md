# SQL Cron Job Examples

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Cron & Troubleshooting](./cron-and-troubleshooting.md) · [API Reference](./api-reference.md)

Copy-paste PostgreSQL scripts for common scheduled maintenance. Create each job in **Routing & Automation → Cron Jobs**, set **Action Type** to **PostgreSQL Script (SQL)**, and paste the SQL.

All schedules run in **UTC**. Replace `'ws_default'` and `'orders-receiver'` with your workspace id and endpoint name. A queue is the delivery queue for one endpoint.

---

## SQL Guard

SQL cron jobs run as the restricted PostgreSQL role `hookrelay_cron`.

| Allowed | Blocked |
|---|---|
| `SELECT` on workspaces, sources, endpoints, routers, events, deliveries, and attempts | `DELETE` from any table other than `events` |
| `UPDATE` of endpoint `active` | `DROP`, `TRUNCATE`, `ALTER`, `CREATE`, `INSERT` |
| `UPDATE` of delivery abort fields (`status`, `next_retry_at`, `last_error`, lock columns, `completed_at`) | Privilege changes and multi-statement scripts |
| `DELETE FROM events` | |

Deleting an event also removes its deliveries and attempt rows through `ON DELETE CASCADE`. Optional: set `HOOKRELAY_CRON_PASSWORD` for a dedicated password for `hookrelay_cron`. When unset, the role reuses the `DATABASE_URL` password.

Always skip in-flight work (`locked_at` set in the last 5 minutes) so a running worker is not interrupted.

---

## 1. Disable an endpoint at 5:00 PM UTC

- **Job Name:** `disable-endpoint-at-17`
- **Schedule (UTC):** `0 17 * * *`
- **Action Type:** `PostgreSQL Script (SQL)`

```sql
UPDATE endpoints
SET active = 0
WHERE workspace_id = 'ws_default'
  AND name = 'orders-receiver';
```

## 2. Enable an endpoint at 5:00 PM UTC

- **Job Name:** `enable-endpoint-at-17`
- **Schedule (UTC):** `0 17 * * *`
- **Action Type:** `PostgreSQL Script (SQL)`

```sql
UPDATE endpoints
SET active = 1
WHERE workspace_id = 'ws_default'
  AND name = 'orders-receiver';
```

Use one job to disable at 5:00 PM and a second job with a different schedule to enable it again.

---

## 3. Delete all events received yesterday for a specific queue

- **Job Name:** `delete-yesterday-orders-queue`
- **Schedule (UTC):** `5 0 * * *` *(daily at 00:05 UTC)*
- **Action Type:** `PostgreSQL Script (SQL)`

```sql
DELETE FROM events e
WHERE e.workspace_id = 'ws_default'
  AND e.received_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'
  AND e.received_at <  date_trunc('day', NOW() AT TIME ZONE 'UTC')
  AND EXISTS (
    SELECT 1
    FROM deliveries d
    JOIN endpoints ep ON ep.id = d.endpoint_id
    WHERE d.event_id = e.id
      AND ep.workspace_id = e.workspace_id
      AND ep.name = 'orders-receiver'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM deliveries d
    WHERE d.event_id = e.id
      AND d.locked_at IS NOT NULL
      AND d.locked_at >= NOW() - INTERVAL '5 minutes'
  );
```

---

## 4. Delete all failed events before today

- **Job Name:** `delete-failed-events-before-today`
- **Schedule (UTC):** `10 0 * * *` *(daily at 00:10 UTC)*
- **Action Type:** `PostgreSQL Script (SQL)`

```sql
DELETE FROM events e
WHERE e.workspace_id = 'ws_default'
  AND e.received_at < date_trunc('day', NOW() AT TIME ZONE 'UTC')
  AND EXISTS (
    SELECT 1
    FROM deliveries d
    WHERE d.event_id = e.id
      AND d.status IN ('failed', 'dead')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM deliveries d
    WHERE d.event_id = e.id
      AND d.locked_at IS NOT NULL
      AND d.locked_at >= NOW() - INTERVAL '5 minutes'
  );
```

---

## 5. Abort delivery of all events received yesterday

This keeps the event payloads and marks unfinished deliveries `dead`, matching dashboard cancel.

- **Job Name:** `abort-yesterday-deliveries`
- **Schedule (UTC):** `15 0 * * *` *(daily at 00:15 UTC)*
- **Action Type:** `PostgreSQL Script (SQL)`

```sql
UPDATE deliveries d
SET status = 'dead',
    next_retry_at = NULL,
    locked_by = NULL,
    locked_at = NULL,
    lock_token = NULL,
    last_error = 'Aborted by cron',
    completed_at = NOW()
FROM events e
WHERE d.event_id = e.id
  AND e.workspace_id = 'ws_default'
  AND e.received_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - INTERVAL '1 day'
  AND e.received_at <  date_trunc('day', NOW() AT TIME ZONE 'UTC')
  AND d.status IN ('pending', 'retrying', 'transform_failed')
  AND (d.locked_at IS NULL OR d.locked_at < NOW() - INTERVAL '5 minutes');
```

---

## Local timezone for "yesterday"

Replace `'UTC'` with an IANA zone such as `'America/New_York'`:

```sql
AND e.received_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/New_York') - INTERVAL '1 day') AT TIME ZONE 'America/New_York'
AND e.received_at <   date_trunc('day', NOW() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York'
```

For 5:00 PM in a local zone, convert that hour to UTC before setting the cron schedule.

---

## How to configure

1. Open **Routing & Automation → Cron Jobs**.
2. Enter **Job Name**, **Schedule (UTC)**, and select **PostgreSQL Script (SQL)**.
3. Paste one of the scripts above and click **Create Cron Job**.
4. Click **Run (`▶`)** and confirm `COMMAND (N rows)` in **Run History** before leaving the job enabled.

> **Dry-run first:** Replace `DELETE FROM events e` with `SELECT COUNT(*) FROM events e` to preview how many rows match.

More cleanup patterns are in [Cron Jobs, Retries & Troubleshooting](./cron-and-troubleshooting.md).
