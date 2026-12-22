import type { Pool } from 'pg';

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

export interface MetricsSnapshotContext {
  db: Pool;
  inFlightCount: number;
  dbSizeBytes: number | null;
  redisConnected: boolean;
  spoolPendingFiles?: number;
  spoolRejectedFiles?: number;
  spoolRecycleBinFiles?: number;
  spoolMovedToRecycleBinTotal?: number;
  spoolWarning?: boolean;
  spoolCountsApproximate?: boolean;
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

  lines.push('# HELP hookrelay_delivery_duration_seconds Outbound webhook delivery HTTP duration in seconds.');
  lines.push('# TYPE hookrelay_delivery_duration_seconds histogram');
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    lines.push(`hookrelay_delivery_duration_seconds_bucket{le="${DURATION_BUCKETS[i]}"} ${durationBucketCounts[i]}`);
  }
  lines.push(`hookrelay_delivery_duration_seconds_bucket{le="+Inf"} ${durationBucketCounts[DURATION_BUCKETS.length]}`);
  lines.push(`hookrelay_delivery_duration_seconds_sum ${durationSum.toFixed(6)}`);
  lines.push(`hookrelay_delivery_duration_seconds_count ${durationCount}`);

  const [deliveryRes, countsRes] = await Promise.all([
    ctx.db.query<{ status: string; count: string }>(
      'SELECT status, COUNT(id)::text AS count FROM deliveries GROUP BY status',
    ),
    ctx.db.query<{
      events_stored: string;
      active_sources: string;
      active_endpoints: string;
      active_routers: string;
      open_circuits: string;
    }>(`
      SELECT
        (SELECT COUNT(id)::text FROM events) AS events_stored,
        (SELECT COUNT(id)::text FROM sources WHERE active = 1) AS active_sources,
        (SELECT COUNT(id)::text FROM endpoints WHERE active = 1) AS active_endpoints,
        (SELECT COUNT(id)::text FROM routers WHERE active = 1) AS active_routers,
        (SELECT COUNT(id)::text FROM endpoints WHERE circuit_state = 'open') AS open_circuits
    `),
  ]);

  const statusCounts = new Map<string, number>([
    ['pending', 0],
    ['retrying', 0],
    ['success', 0],
    ['failed', 0],
    ['dead', 0],
  ]);
  for (const row of deliveryRes.rows) {
    statusCounts.set(row.status, Number(row.count));
  }

  lines.push('# HELP hookrelay_queue_deliveries Current count of delivery rows by status.');
  lines.push('# TYPE hookrelay_queue_deliveries gauge');
  for (const [status, count] of statusCounts.entries()) {
    lines.push(`hookrelay_queue_deliveries{status="${status}"} ${count}`);
  }

  const c = countsRes.rows[0];
  lines.push('# HELP hookrelay_events_stored Total webhook events currently stored in PostgreSQL.');
  lines.push('# TYPE hookrelay_events_stored gauge');
  lines.push(`hookrelay_events_stored ${Number(c?.events_stored ?? 0)}`);

  lines.push('# HELP hookrelay_sources_active Number of active webhook sources.');
  lines.push('# TYPE hookrelay_sources_active gauge');
  lines.push(`hookrelay_sources_active ${Number(c?.active_sources ?? 0)}`);

  lines.push('# HELP hookrelay_endpoints_active Number of active forwarding endpoints.');
  lines.push('# TYPE hookrelay_endpoints_active gauge');
  lines.push(`hookrelay_endpoints_active ${Number(c?.active_endpoints ?? 0)}`);

  lines.push('# HELP hookrelay_routers_active Number of active routers.');
  lines.push('# TYPE hookrelay_routers_active gauge');
  lines.push(`hookrelay_routers_active ${Number(c?.active_routers ?? 0)}`);

  lines.push('# HELP hookrelay_endpoints_circuit_open Number of endpoints with open circuit breakers.');
  lines.push('# TYPE hookrelay_endpoints_circuit_open gauge');
  lines.push(`hookrelay_endpoints_circuit_open ${Number(c?.open_circuits ?? 0)}`);

  lines.push('# HELP hookrelay_worker_in_flight Number of outbound deliveries currently in flight.');
  lines.push('# TYPE hookrelay_worker_in_flight gauge');
  lines.push(`hookrelay_worker_in_flight ${ctx.inFlightCount}`);

  if (ctx.dbSizeBytes !== null) {
    lines.push('# HELP hookrelay_db_size_bytes PostgreSQL database size on disk in bytes.');
    lines.push('# TYPE hookrelay_db_size_bytes gauge');
    lines.push(`hookrelay_db_size_bytes ${ctx.dbSizeBytes}`);
  }

  lines.push('# HELP hookrelay_rate_limiter_redis_connected Whether the required Redis client is connected (1=yes, 0=no).');
  lines.push('# TYPE hookrelay_rate_limiter_redis_connected gauge');
  lines.push(`hookrelay_rate_limiter_redis_connected ${ctx.redisConnected ? 1 : 0}`);

  lines.push('# HELP hookrelay_redis_connected Whether the required Redis client is connected (1=yes, 0=no).');
  lines.push('# TYPE hookrelay_redis_connected gauge');
  lines.push(`hookrelay_redis_connected ${ctx.redisConnected ? 1 : 0}`);

  if (ctx.spoolPendingFiles !== undefined) {
    lines.push('# HELP hookrelay_spool_pending_files Number of incoming webhook files waiting in the disk write-ahead spool.');
    lines.push('# TYPE hookrelay_spool_pending_files gauge');
    lines.push(`hookrelay_spool_pending_files ${ctx.spoolPendingFiles}`);
  }
  if (ctx.spoolRejectedFiles !== undefined) {
    lines.push('# HELP hookrelay_spool_rejected_files Number of rejected webhook files preserved in spool/rejected.');
    lines.push('# TYPE hookrelay_spool_rejected_files gauge');
    lines.push(`hookrelay_spool_rejected_files ${ctx.spoolRejectedFiles}`);
  }
  if (ctx.spoolRecycleBinFiles !== undefined) {
    lines.push('# HELP hookrelay_spool_recycle_bin_files Number of preserved webhook files waiting in spool/recycle-bin (alert when > 0).');
    lines.push('# TYPE hookrelay_spool_recycle_bin_files gauge');
    lines.push(`hookrelay_spool_recycle_bin_files ${ctx.spoolRecycleBinFiles}`);

    lines.push('# HELP hookrelay_spool_recycle_bin_non_empty Whether spool/recycle-bin contains files awaiting review or cleanup (1=yes, 0=no).');
    lines.push('# TYPE hookrelay_spool_recycle_bin_non_empty gauge');
    lines.push(`hookrelay_spool_recycle_bin_non_empty ${ctx.spoolRecycleBinFiles > 0 ? 1 : 0}`);
  }
  lines.push('# HELP hookrelay_spool_moved_to_recycle_bin_total Total webhook files moved to spool/recycle-bin in this process session.');
  lines.push('# TYPE hookrelay_spool_moved_to_recycle_bin_total counter');
  lines.push(`hookrelay_spool_moved_to_recycle_bin_total ${ctx.spoolMovedToRecycleBinTotal ?? spoolMovedToRecycleBinTotal}`);
  if (ctx.spoolWarning !== undefined) {
    lines.push('# HELP hookrelay_spool_warning Whether any disk spool warning is active (threshold exceeded or recycle bin non-empty) (1=yes, 0=no).');
    lines.push('# TYPE hookrelay_spool_warning gauge');
    lines.push(`hookrelay_spool_warning ${ctx.spoolWarning ? 1 : 0}`);
  }
  if (ctx.spoolCountsApproximate !== undefined) {
    lines.push('# HELP hookrelay_spool_counts_approximate Whether spool file counts hit the bounded scan cap (1=approximate, 0=exact).');
    lines.push('# TYPE hookrelay_spool_counts_approximate gauge');
    lines.push(`hookrelay_spool_counts_approximate ${ctx.spoolCountsApproximate ? 1 : 0}`);
  }

  lines.push('# HELP hookrelay_process_uptime_seconds Process uptime in seconds.');
  lines.push('# TYPE hookrelay_process_uptime_seconds gauge');
  lines.push(`hookrelay_process_uptime_seconds ${Math.round(process.uptime())}`);

  lines.push('# HELP hookrelay_process_memory_rss_bytes Process resident set size in bytes.');
  lines.push('# TYPE hookrelay_process_memory_rss_bytes gauge');
  lines.push(`hookrelay_process_memory_rss_bytes ${process.memoryUsage().rss}`);

  return `${lines.join('\n')}\n`;
}
