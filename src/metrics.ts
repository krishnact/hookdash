import type { Database } from 'better-sqlite3';

const DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// In-process counters & histogram
const eventsReceived = new Map<string, number>();
const eventsRateLimited = new Map<string, number>();
const eventsInvalidSig = new Map<string, number>();
const deliveriesTotal = new Map<string, number>();
const deliveriesRateLimited = new Map<string, number>();

const durationBucketCounts = new Array<number>(DURATION_BUCKETS.length + 1).fill(0);
let durationSum = 0;
let durationCount = 0;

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
      durationBucketCounts[DURATION_BUCKETS.length]++; // +Inf
    }
  },
  recordDeliveryRateLimited(endpointId: string): void {
    incMap(deliveriesRateLimited, endpointId);
  },
};

export interface MetricsSnapshotContext {
  db: Database;
  inFlightCount: number;
  dbSizeBytes: number | null;
  redisConnected: boolean;
}

/**
 * Render all counters, histograms, and live SQLite gauges in Prometheus
 * text exposition format (version 0.0.4).
 */
export function renderPrometheusMetrics(ctx: MetricsSnapshotContext): string {
  const lines: string[] = [];

  const emitCounterMap = (name: string, help: string, label: string, map: Map<string, number>) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} counter`);
    for (const [k, v] of map.entries()) {
      lines.push(`${name}{${label}="${escapeLabel(k)}"} ${v}`);
    }
  };

  emitCounterMap(
    'hookdash_events_received_total',
    'Total webhook events accepted by source.',
    'source',
    eventsReceived,
  );
  emitCounterMap(
    'hookdash_events_rate_limited_total',
    'Total incoming webhook requests rejected with HTTP 429 due to source rate limits.',
    'source',
    eventsRateLimited,
  );
  emitCounterMap(
    'hookdash_events_invalid_signature_total',
    'Total incoming webhook requests rejected due to invalid signatures.',
    'source',
    eventsInvalidSig,
  );
  emitCounterMap(
    'hookdash_deliveries_total',
    'Total webhook delivery attempts completed by resulting status.',
    'status',
    deliveriesTotal,
  );
  emitCounterMap(
    'hookdash_deliveries_rate_limited_total',
    'Total webhook deliveries deferred due to endpoint rate limits.',
    'endpoint_id',
    deliveriesRateLimited,
  );

  // Delivery duration histogram
  lines.push('# HELP hookdash_delivery_duration_seconds Outbound webhook delivery HTTP duration in seconds.');
  lines.push('# TYPE hookdash_delivery_duration_seconds histogram');
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    lines.push(`hookdash_delivery_duration_seconds_bucket{le="${DURATION_BUCKETS[i]}"} ${durationBucketCounts[i]}`);
  }
  lines.push(`hookdash_delivery_duration_seconds_bucket{le="+Inf"} ${durationBucketCounts[DURATION_BUCKETS.length]}`);
  lines.push(`hookdash_delivery_duration_seconds_sum ${durationSum.toFixed(6)}`);
  lines.push(`hookdash_delivery_duration_seconds_count ${durationCount}`);

  // Live SQLite gauges
  const deliveryRows = ctx.db
    .prepare('SELECT status, COUNT(id) AS count FROM deliveries GROUP BY status')
    .all() as { status: string; count: number }[];
  const statusCounts = new Map<string, number>([
    ['pending', 0],
    ['retrying', 0],
    ['success', 0],
    ['failed', 0],
    ['dead', 0],
  ]);
  for (const row of deliveryRows) {
    statusCounts.set(row.status, row.count);
  }

  lines.push('# HELP hookdash_queue_deliveries Current count of delivery rows by status.');
  lines.push('# TYPE hookdash_queue_deliveries gauge');
  for (const [status, count] of statusCounts.entries()) {
    lines.push(`hookdash_queue_deliveries{status="${status}"} ${count}`);
  }

  const eventsStored = (ctx.db.prepare('SELECT COUNT(id) AS count FROM events').get() as { count: number })?.count ?? 0;
  const activeSources = (ctx.db.prepare('SELECT COUNT(id) AS count FROM sources WHERE active = 1').get() as { count: number })?.count ?? 0;
  const activeEndpoints = (ctx.db.prepare('SELECT COUNT(id) AS count FROM endpoints WHERE active = 1').get() as { count: number })?.count ?? 0;
  const openCircuits = (ctx.db.prepare("SELECT COUNT(id) AS count FROM endpoints WHERE circuit_state = 'open'").get() as { count: number })?.count ?? 0;

  lines.push('# HELP hookdash_events_stored Total webhook events currently stored in SQLite.');
  lines.push('# TYPE hookdash_events_stored gauge');
  lines.push(`hookdash_events_stored ${eventsStored}`);

  lines.push('# HELP hookdash_sources_active Number of active webhook sources.');
  lines.push('# TYPE hookdash_sources_active gauge');
  lines.push(`hookdash_sources_active ${activeSources}`);

  lines.push('# HELP hookdash_endpoints_active Number of active forwarding endpoints.');
  lines.push('# TYPE hookdash_endpoints_active gauge');
  lines.push(`hookdash_endpoints_active ${activeEndpoints}`);

  lines.push('# HELP hookdash_endpoints_circuit_open Number of endpoints with open circuit breakers.');
  lines.push('# TYPE hookdash_endpoints_circuit_open gauge');
  lines.push(`hookdash_endpoints_circuit_open ${openCircuits}`);

  lines.push('# HELP hookdash_worker_in_flight Number of outbound deliveries currently in flight.');
  lines.push('# TYPE hookdash_worker_in_flight gauge');
  lines.push(`hookdash_worker_in_flight ${ctx.inFlightCount}`);

  if (ctx.dbSizeBytes !== null) {
    lines.push('# HELP hookdash_db_size_bytes SQLite database and WAL size on disk in bytes.');
    lines.push('# TYPE hookdash_db_size_bytes gauge');
    lines.push(`hookdash_db_size_bytes ${ctx.dbSizeBytes}`);
  }

  lines.push('# HELP hookdash_rate_limiter_redis_connected Whether the Redis rate limiter client is connected (1=yes, 0=no).');
  lines.push('# TYPE hookdash_rate_limiter_redis_connected gauge');
  lines.push(`hookdash_rate_limiter_redis_connected ${ctx.redisConnected ? 1 : 0}`);

  lines.push('# HELP hookdash_process_uptime_seconds Process uptime in seconds.');
  lines.push('# TYPE hookdash_process_uptime_seconds gauge');
  lines.push(`hookdash_process_uptime_seconds ${Math.round(process.uptime())}`);

  lines.push('# HELP hookdash_process_memory_rss_bytes Process resident set size in bytes.');
  lines.push('# TYPE hookdash_process_memory_rss_bytes gauge');
  lines.push(`hookdash_process_memory_rss_bytes ${process.memoryUsage().rss}`);

  return `${lines.join('\n')}\n`;
}
