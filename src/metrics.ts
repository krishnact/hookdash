import type { Pool } from 'pg';
import { firstEligibleDueSql, retryBackoffDueSql } from './delivery/delay.js';
import { getDeliverySettings } from './delivery/settings.js';
import type { WalDiskSnapshot } from './ingestion/wal.js';
import { getTransformCacheStats } from './delivery/transform.js';

const DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const eventsReceived = new Map<string, number>();
const eventsRateLimited = new Map<string, number>();
const eventsInvalidSig = new Map<string, number>();
const deliveriesTotal = new Map<string, number>();
const deliveriesRateLimited = new Map<string, number>();

const durationBucketCounts = new Array<number>(DURATION_BUCKETS.length + 1).fill(0);
let durationSum = 0;
let durationCount = 0;
let spoolMovedToRecycleBinTotal = 0;

function incMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function emitGauge(lines: string[], name: string, help: string, value: number): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} gauge`);
  lines.push(`${name} ${value}`);
}

function emitCounter(lines: string[], name: string, help: string, value: number): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} counter`);
  lines.push(`${name} ${value}`);
}

export const metrics = {
  recordEventReceived(source: string): void {
    incMap(eventsReceived, source);
  },
  recordEventRateLimited(source: string): void {
    incMap(eventsRateLimited, source);
  },
  recordEventInvalidSignature(source: string): void {
    incMap(eventsInvalidSig, source);
  },
  recordDelivery(status: string, durationMs?: number): void {
    incMap(deliveriesTotal, status);
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      const sec = durationMs / 1000;
      durationSum += sec;
      durationCount++;
      for (let i = 0; i < DURATION_BUCKETS.length; i++) {
        if (sec <= DURATION_BUCKETS[i]) {
          durationBucketCounts[i]++;
        }
      }
      durationBucketCounts[DURATION_BUCKETS.length]++;
    }
  },
  recordDeliveryRateLimited(endpointId: string): void {
    incMap(deliveriesRateLimited, endpointId);
  },
  recordSpoolMovedToRecycleBin(): void {
    spoolMovedToRecycleBinTotal++;
  },
};

export interface SpoolMetricsSnapshot {
  pendingFiles: number;
  rejectedFiles: number;
  recycleBinFiles: number;
  movedToRecycleBinTotal: number;
  warning: boolean;
  countsApproximate: boolean;
  oldestPendingAgeMs: number | null;
  draining: boolean;
  writtenTotal: number;
  drainedTotal: number;
  rejectedTotal: number;
}

export interface MetricsSnapshotContext {
  db: Pool;
  inFlightCount: number;
  dbSizeBytes: number | null;
  redisConnected: boolean;
  spool?: SpoolMetricsSnapshot;
  wal?: WalDiskSnapshot;
}

export async function renderPrometheusMetrics(ctx: MetricsSnapshotContext): Promise<string> {
  const lines: string[] = [];

  const emitCounterMap = (name: string, help: string, label: string, map: Map<string, number>) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} counter`);
    for (const [k, v] of map.entries()) {
      lines.push(`${name}{${label}="${escapeLabel(k)}"} ${v}`);
    }
  };

  emitCounterMap('hookrelay_events_received_total', 'Total webhook events accepted by source.', 'source', eventsReceived);
  emitCounterMap('hookrelay_events_rate_limited_total', 'Total incoming webhook requests rejected with HTTP 429 due to source rate limits.', 'source', eventsRateLimited);
  emitCounterMap('hookrelay_events_invalid_signature_total', 'Total incoming webhook requests rejected due to invalid signatures.', 'source', eventsInvalidSig);
  emitCounterMap('hookrelay_deliveries_total', 'Total webhook delivery attempts completed by resulting status.', 'status', deliveriesTotal);
  emitCounterMap('hookrelay_deliveries_rate_limited_total', 'Total webhook deliveries deferred due to endpoint rate limits.', 'endpoint_id', deliveriesRateLimited);

  const transformCache = getTransformCacheStats();
  emitGauge(lines, 'hookrelay_transform_cache_entries', 'Number of compiled transform scripts currently cached.', transformCache.entries);
  emitGauge(lines, 'hookrelay_transform_cache_max_entries', 'Maximum number of compiled transform scripts retained in the cache.', transformCache.maxEntries);
  emitCounter(lines, 'hookrelay_transform_cache_hits_total', 'Total compiled transform cache hits in this process session.', transformCache.hits);
  emitCounter(lines, 'hookrelay_transform_cache_misses_total', 'Total compiled transform cache misses in this process session.', transformCache.misses);
  emitCounter(lines, 'hookrelay_transform_cache_evictions_total', 'Total compiled transform cache evictions in this process session.', transformCache.evictions);
  emitCounter(lines, 'hookrelay_transform_cache_invalidations_total', 'Total compiled transform cache invalidations in this process session.', transformCache.invalidations);

  lines.push('# HELP hookrelay_delivery_duration_seconds Outbound webhook delivery HTTP duration in seconds.');
  lines.push('# TYPE hookrelay_delivery_duration_seconds histogram');
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    lines.push(`hookrelay_delivery_duration_seconds_bucket{le="${DURATION_BUCKETS[i]}"} ${durationBucketCounts[i]}`);
  }
  lines.push(`hookrelay_delivery_duration_seconds_bucket{le="+Inf"} ${durationBucketCounts[DURATION_BUCKETS.length]}`);
  lines.push(`hookrelay_delivery_duration_seconds_sum ${durationSum.toFixed(6)}`);
  lines.push(`hookrelay_delivery_duration_seconds_count ${durationCount}`);

  const deliverySettings = await getDeliverySettings(ctx.db);
  const circuitCutoff = new Date(Date.now() - deliverySettings.circuit_cooldown_ms).toISOString();
  const dueSql = `${firstEligibleDueSql('d', 'NOW()')} AND ${retryBackoffDueSql('d', 'NOW()')}`;

  const [deliveryRes, countsRes, queueRes, workerRes] = await Promise.all([
    ctx.db.query<{ status: string; count: string }>(
      'SELECT status, COUNT(id)::text AS count FROM deliveries GROUP BY status',
    ),
    ctx.db.query<{
      events_stored: string;
      events_today: string;
      active_sources: string;
      active_endpoints: string;
      active_routers: string;
      open_circuits: string;
    }>(`
      SELECT
        (SELECT COUNT(id)::text FROM events) AS events_stored,
        (SELECT COUNT(id)::text FROM events WHERE received_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')) AS events_today,
        (SELECT COUNT(id)::text FROM sources WHERE active = 1) AS active_sources,
        (SELECT COUNT(id)::text FROM endpoints WHERE active = 1) AS active_endpoints,
        (SELECT COUNT(id)::text FROM routers WHERE active = 1) AS active_routers,
        (SELECT COUNT(id)::text FROM endpoints WHERE circuit_state = 'open') AS open_circuits
    `),
    ctx.db.query<{
      total_queued: string;
      due_now: string;
      deferred_future: string;
      blocked_endpoint_inactive: string;
      blocked_circuit_open: string;
      orphaned_endpoint: string;
      oldest_queued_age_seconds: string | null;
    }>(`
      SELECT
        COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END)::text AS total_queued,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= $1::timestamptz)
            AND ${dueSql} THEN 1
        END)::text AS due_now,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= $1::timestamptz)
            AND NOT (${dueSql}) THEN 1
        END)::text AS deferred_future,
        COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 0 THEN 1 END)::text AS blocked_endpoint_inactive,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND e.circuit_state = 'open' AND e.circuit_last_failure_at IS NOT NULL AND e.circuit_last_failure_at > $1::timestamptz THEN 1
        END)::text AS blocked_circuit_open,
        COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND e.id IS NULL THEN 1 END)::text AS orphaned_endpoint,
        EXTRACT(EPOCH FROM (NOW() - MIN(CASE WHEN d.status IN ('pending', 'retrying') THEN d.created_at END)))::text AS oldest_queued_age_seconds
      FROM deliveries d
      LEFT JOIN endpoints e ON d.endpoint_id = e.id
    `, [circuitCutoff]),
    ctx.db.query<{ pods: string; in_flight: string }>(`
      SELECT
        COUNT(*)::text AS pods,
        COALESCE(SUM(in_flight_count), 0)::text AS in_flight
      FROM worker_heartbeats
      WHERE last_seen_at > NOW() - INTERVAL '30 seconds'
    `).catch(() => ({ rows: [{ pods: '0', in_flight: '0' }] })),
  ]);

  const statusCounts = new Map<string, number>([
    ['pending', 0],
    ['retrying', 0],
    ['success', 0],
    ['failed', 0],
    ['dead', 0],
    ['transform_failed', 0],
  ]);
  for (const row of deliveryRes.rows) {
    statusCounts.set(row.status, Number(row.count));
  }

  lines.push('# HELP hookrelay_queue_deliveries Current count of delivery rows by status.');
  lines.push('# TYPE hookrelay_queue_deliveries gauge');
  for (const [status, count] of statusCounts.entries()) {
    lines.push(`hookrelay_queue_deliveries{status="${status}"} ${count}`);
  }

  const queue = queueRes.rows[0];
  emitGauge(lines, 'hookrelay_queue_queued', 'Deliveries currently pending or retrying.', Number(queue?.total_queued ?? 0));
  emitGauge(lines, 'hookrelay_queue_due', 'Queued deliveries eligible to send now.', Number(queue?.due_now ?? 0));
  emitGauge(lines, 'hookrelay_queue_deferred', 'Queued deliveries waiting on delay or retry backoff.', Number(queue?.deferred_future ?? 0));
  emitGauge(lines, 'hookrelay_queue_blocked_inactive', 'Queued deliveries whose endpoint is inactive.', Number(queue?.blocked_endpoint_inactive ?? 0));
  emitGauge(lines, 'hookrelay_queue_blocked_circuit_open', 'Queued deliveries blocked by an open circuit breaker.', Number(queue?.blocked_circuit_open ?? 0));
  emitGauge(lines, 'hookrelay_queue_orphaned', 'Queued deliveries whose endpoint no longer exists.', Number(queue?.orphaned_endpoint ?? 0));
  emitGauge(
    lines,
    'hookrelay_queue_oldest_age_seconds',
    'Age in seconds of the oldest pending or retrying delivery.',
    Math.max(0, Math.round(Number(queue?.oldest_queued_age_seconds ?? 0))),
  );

  const c = countsRes.rows[0];
  emitGauge(lines, 'hookrelay_events_stored', 'Total webhook events currently stored in PostgreSQL.', Number(c?.events_stored ?? 0));
  emitGauge(lines, 'hookrelay_events_today', 'Webhook events received since UTC midnight.', Number(c?.events_today ?? 0));
  emitGauge(lines, 'hookrelay_sources_active', 'Number of active webhook sources.', Number(c?.active_sources ?? 0));
  emitGauge(lines, 'hookrelay_endpoints_active', 'Number of active forwarding endpoints.', Number(c?.active_endpoints ?? 0));
  emitGauge(lines, 'hookrelay_routers_active', 'Number of active routers.', Number(c?.active_routers ?? 0));
  emitGauge(lines, 'hookrelay_endpoints_circuit_open', 'Number of endpoints with open circuit breakers.', Number(c?.open_circuits ?? 0));

  emitGauge(lines, 'hookrelay_worker_in_flight', 'Number of outbound deliveries currently in flight on this API process.', ctx.inFlightCount);
  emitGauge(lines, 'hookrelay_worker_pods', 'Worker processes that heartbeat in the last 30 seconds.', Number(workerRes.rows[0]?.pods ?? 0));
  emitGauge(lines, 'hookrelay_workers_in_flight', 'In-flight deliveries reported by live worker heartbeats.', Number(workerRes.rows[0]?.in_flight ?? 0));

  if (ctx.dbSizeBytes !== null) {
    emitGauge(lines, 'hookrelay_db_size_bytes', 'PostgreSQL database size on disk in bytes.', ctx.dbSizeBytes);
  }

  emitGauge(lines, 'hookrelay_rate_limiter_redis_connected', 'Whether the required Redis client is connected (1=yes, 0=no).', ctx.redisConnected ? 1 : 0);
  emitGauge(lines, 'hookrelay_redis_connected', 'Whether the required Redis client is connected (1=yes, 0=no).', ctx.redisConnected ? 1 : 0);

  if (ctx.spool) {
    emitGauge(lines, 'hookrelay_spool_pending_files', 'Number of incoming webhook files waiting in the disk write-ahead spool.', ctx.spool.pendingFiles);
    emitGauge(lines, 'hookrelay_spool_rejected_files', 'Number of rejected webhook files preserved in spool/rejected.', ctx.spool.rejectedFiles);
    emitGauge(lines, 'hookrelay_spool_recycle_bin_files', 'Number of preserved webhook files waiting in spool/recycle-bin (alert when > 0).', ctx.spool.recycleBinFiles);
    emitGauge(lines, 'hookrelay_spool_recycle_bin_non_empty', 'Whether spool/recycle-bin contains files awaiting review or cleanup (1=yes, 0=no).', ctx.spool.recycleBinFiles > 0 ? 1 : 0);
    emitCounter(lines, 'hookrelay_spool_moved_to_recycle_bin_total', 'Total webhook files moved to spool/recycle-bin in this process session.', ctx.spool.movedToRecycleBinTotal);
    emitGauge(lines, 'hookrelay_spool_warning', 'Whether any disk spool warning is active (threshold exceeded or recycle bin non-empty) (1=yes, 0=no).', ctx.spool.warning ? 1 : 0);
    emitGauge(lines, 'hookrelay_spool_counts_approximate', 'Whether spool file counts hit the bounded scan cap (1=approximate, 0=exact).', ctx.spool.countsApproximate ? 1 : 0);
    emitGauge(lines, 'hookrelay_spool_oldest_pending_age_seconds', 'Age in seconds of the oldest pending spool file.', Math.max(0, Math.round((ctx.spool.oldestPendingAgeMs ?? 0) / 1000)));
    emitGauge(lines, 'hookrelay_spool_draining', 'Whether the disk spool is currently draining into PostgreSQL (1=yes, 0=no).', ctx.spool.draining ? 1 : 0);
    emitCounter(lines, 'hookrelay_spool_written_total', 'Webhook payloads written to the disk spool in this process session.', ctx.spool.writtenTotal);
    emitCounter(lines, 'hookrelay_spool_drained_total', 'Webhook payloads drained from the disk spool in this process session.', ctx.spool.drainedTotal);
    emitCounter(lines, 'hookrelay_spool_rejected_total', 'Webhook payloads rejected during spool drain in this process session.', ctx.spool.rejectedTotal);
  } else {
    emitCounter(lines, 'hookrelay_spool_moved_to_recycle_bin_total', 'Total webhook files moved to spool/recycle-bin in this process session.', spoolMovedToRecycleBinTotal);
  }

  const wal = ctx.wal;
  emitGauge(lines, 'hookrelay_wal_present', 'Whether the API process can read the ingest WAL directory (1=yes, 0=no).', wal?.present ? 1 : 0);
  if (wal?.present) {
    emitGauge(lines, 'hookrelay_wal_segment_count', 'Number of WAL segment files in WAL_DIR.', wal.segment_count);
    emitGauge(lines, 'hookrelay_wal_pending_bytes', 'WAL bytes not yet drained past the checkpoint.', wal.pending_bytes);
    emitGauge(lines, 'hookrelay_wal_rejected_bytes', 'Size of WAL rejected.log in bytes.', wal.rejected_bytes);
    emitGauge(lines, 'hookrelay_wal_recycle_bin_bytes', 'Size of WAL recycle-bin.log in bytes.', wal.recycle_bin_bytes);
    emitGauge(lines, 'hookrelay_wal_recycle_bin_non_empty', 'Whether WAL recycle-bin.log contains preserved payloads (1=yes, 0=no).', wal.recycle_bin_non_empty ? 1 : 0);
    emitGauge(lines, 'hookrelay_wal_checkpoint_segment', 'WAL checkpoint segment number.', wal.checkpoint_segment);
    emitGauge(lines, 'hookrelay_wal_checkpoint_offset', 'WAL checkpoint byte offset in the checkpoint segment.', wal.checkpoint_offset);
    if (wal.available_bytes !== null) {
      emitGauge(lines, 'hookrelay_wal_available_bytes', 'Free filesystem bytes for the WAL directory.', wal.available_bytes);
    }
    emitGauge(lines, 'hookrelay_wal_disk_warning', 'Whether WAL free space is at warning or critical level (1=yes, 0=no).', wal.disk_pressure === 'warning' || wal.disk_pressure === 'critical' ? 1 : 0);
    emitGauge(lines, 'hookrelay_wal_disk_critical', 'Whether WAL free space is at the critical reserve (1=yes, 0=no).', wal.disk_pressure === 'critical' ? 1 : 0);
  }

  emitGauge(lines, 'hookrelay_process_uptime_seconds', 'Process uptime in seconds.', Math.round(process.uptime()));
  emitGauge(lines, 'hookrelay_process_memory_rss_bytes', 'Process resident set size in bytes.', process.memoryUsage().rss);

  return `${lines.join('\n')}\n`;
}
