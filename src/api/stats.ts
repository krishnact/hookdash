import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { Stats } from '../types/index.js';
import { requireWorkspace } from '../workspaces.js';
import {
  appendTimeFilter,
  bucketSql,
  buildEmptyBuckets,
  chartWindowFilter,
  fillBuckets,
  parseStatsRange,
  type ParsedStatsRange,
} from './stats-range.js';

function calcSuccessRate(success: number, failed: number, dead: number): number {
  const denom = success + failed + dead;
  return denom > 0 ? Math.round((success / denom) * 1000) / 10 : 100.0;
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function readRange(query: unknown, reply: FastifyReply): ParsedStatsRange | null {
  const parsed = parseStatsRange((query ?? {}) as { from?: string; to?: string });
  if ('error' in parsed) {
    reply.status(400).send({ error: parsed.error });
    return null;
  }
  return parsed;
}

export const statsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/stats
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const range = readRange(request.query, reply);
    if (!range) return;

    const todayStr = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;

    const eventParams: unknown[] = [todayStr, ws.id];
    const eventTimeSql = appendTimeFilter('received_at', range, eventParams);

    const deliveryParams: unknown[] = [ws.id];
    const deliveryTimeSql = appendTimeFilter('d.created_at', range, deliveryParams);

    const hourParams: unknown[] = [ws.id];
    const hourTimeSql = chartWindowFilter('received_at', range, hourParams);

    const topSourceParams: unknown[] = [ws.id];
    const topSourceTimeSql = appendTimeFilter('e.received_at', range, topSourceParams);

    const topTypeParams: unknown[] = [ws.id];
    const topTypeTimeSql = appendTimeFilter('received_at', range, topTypeParams);

    const hourBucket = bucketSql('received_at', range.grain);

    const [eventCountsRes, deliveryRes, hoursRes, topSourcesRes, topTypesRes] = await Promise.all([
      db.query<{ total: string; today: string }>(
        `SELECT COUNT(id)::text AS total,
                COUNT(CASE WHEN received_at >= $1::timestamptz THEN 1 END)::text AS today
         FROM events
         WHERE workspace_id = $2${eventTimeSql}`,
        eventParams,
      ),
      db.query<{ status: string; count: string }>(
        `SELECT d.status, COUNT(d.id)::text AS count
         FROM deliveries d
         JOIN events e ON e.id = d.event_id
         WHERE e.workspace_id = $1${deliveryTimeSql}
         GROUP BY d.status`,
        deliveryParams,
      ),
      db.query<{ hour_bucket: string; count: string }>(
        `SELECT ${hourBucket} AS hour_bucket,
                COUNT(id)::text AS count
         FROM events
         WHERE workspace_id = $1${hourTimeSql}
         GROUP BY hour_bucket
         ORDER BY hour_bucket ASC`,
        hourParams,
      ),
      db.query<{ name: string; count: string }>(
        `SELECT s.name, COUNT(e.id)::text AS count
         FROM events e JOIN sources s ON e.source_id = s.id
         WHERE e.workspace_id = $1${topSourceTimeSql}
         GROUP BY s.name
         ORDER BY COUNT(e.id) DESC
         LIMIT 5`,
        topSourceParams,
      ),
      db.query<{ type: string; count: string }>(
        `SELECT event_type AS type, COUNT(id)::text AS count
         FROM events
         WHERE workspace_id = $1 AND event_type IS NOT NULL${topTypeTimeSql}
         GROUP BY event_type
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        topTypeParams,
      ),
    ]);

    const totalEvents = Number(eventCountsRes.rows[0]?.total ?? 0);
    const eventsToday = Number(eventCountsRes.rows[0]?.today ?? 0);

    let totalDeliveries = 0;
    let successfulDeliveries = 0;
    let failedDeliveries = 0;
    let deadDeliveries = 0;
    let pendingDeliveries = 0;

    for (const row of deliveryRes.rows) {
      const c = Number(row.count);
      totalDeliveries += c;
      if (row.status === 'success') successfulDeliveries = c;
      else if (row.status === 'failed' || row.status === 'retrying') failedDeliveries += c;
      else if (row.status === 'dead') deadDeliveries = c;
      else if (row.status === 'pending') pendingDeliveries = c;
    }

    const stats: Stats = {
      total_events: totalEvents,
      events_today: eventsToday,
      total_deliveries: totalDeliveries,
      successful_deliveries: successfulDeliveries,
      failed_deliveries: failedDeliveries,
      dead_deliveries: deadDeliveries,
      pending_deliveries: pendingDeliveries,
      success_rate: calcSuccessRate(successfulDeliveries, failedDeliveries, deadDeliveries),
      events_per_hour: fillBuckets(buildEmptyBuckets(range), hoursRes.rows),
      top_sources: topSourcesRes.rows.map((r) => ({ name: r.name, count: Number(r.count) })),
      top_event_types: topTypesRes.rows.map((r) => ({ type: r.type, count: Number(r.count) })),
      range_from: range.from,
      range_to: range.to,
      bucket: range.grain,
    };

    return stats;
  });

  // GET /api/stats/breakdown — per-source & per-endpoint metrics with range sparklines
  fastify.get('/breakdown', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const range = readRange(request.query, reply);
    if (!range) return;
    const query = (request.query ?? {}) as { search?: string; type?: string };
    const search = (query.search ?? '').trim().toLowerCase();
    const typeFilter = query.type === 'source' || query.type === 'endpoint' ? query.type : 'all';

    const todayStr = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    const sourceParams: unknown[] = [todayStr, last24h, ws.id];
    const sourceJoinTime = appendTimeFilter('e.received_at', range, sourceParams);

    const sourceDeliveryParams: unknown[] = [ws.id];
    const sourceDeliveryTime = appendTimeFilter('e.received_at', range, sourceDeliveryParams);

    const sourceHourParams: unknown[] = [ws.id];
    const sourceHourTime = chartWindowFilter('received_at', range, sourceHourParams);

    const endpointParams: unknown[] = [last24h, ws.id];
    const endpointJoinTime = appendTimeFilter('d.created_at', range, endpointParams);

    const endpointHourParams: unknown[] = [ws.id];
    const endpointHourTime = chartWindowFilter('d.created_at', range, endpointHourParams);

    const eventHourBucket = bucketSql('received_at', range.grain);
    const deliveryHourBucket = bucketSql('d.created_at', range.grain);

    const [
      sourcesRes,
      sourceDeliveriesRes,
      sourceHoursRes,
      endpointsRes,
      endpointHoursRes,
    ] = await Promise.all([
      db.query(
        `SELECT
           s.id, s.name, s.provider, s.active,
           CASE WHEN s.signing_secret IS NOT NULL AND s.signing_secret != '' THEN 1 ELSE 0 END AS has_signing_secret,
           s.rate_limit_count, s.rate_limit_window_sec,
           (SELECT COUNT(DISTINCT re.endpoint_id)::int
              FROM router_sources rs
              JOIN router_endpoints re ON re.router_id = rs.router_id
             WHERE rs.source_id = s.id) AS endpoint_count,
           (SELECT COUNT(sat.token_id)::int FROM source_auth_tokens sat WHERE sat.source_id = s.id) AS auth_token_count,
           COUNT(e.id)::int AS total_events,
           COUNT(CASE WHEN e.received_at >= $1::timestamptz THEN 1 END)::int AS events_today,
           COUNT(CASE WHEN e.received_at >= $2::timestamptz THEN 1 END)::int AS events_24h,
           COUNT(CASE WHEN e.signature_valid = 0 THEN 1 END)::int AS invalid_signatures,
           MAX(e.received_at) AS last_event_at
         FROM sources s
         LEFT JOIN events e ON e.source_id = s.id${sourceJoinTime}
         WHERE s.workspace_id = $3
         GROUP BY s.id
         ORDER BY COUNT(e.id) DESC, s.name ASC`,
        sourceParams,
      ),
      db.query(
        `SELECT
           e.source_id,
           COUNT(d.id)::int AS total_deliveries,
           COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
           COUNT(CASE WHEN d.status = 'pending' THEN 1 END)::int AS pending_count,
           COUNT(CASE WHEN d.status = 'retrying' THEN 1 END)::int AS retrying_count,
           COUNT(CASE WHEN d.status = 'failed' THEN 1 END)::int AS failed_count,
           COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead_count
         FROM events e
         JOIN deliveries d ON d.event_id = e.id
         WHERE e.workspace_id = $1${sourceDeliveryTime}
         GROUP BY e.source_id`,
        sourceDeliveryParams,
      ),
      db.query(
        `SELECT source_id,
                ${eventHourBucket} AS hour_bucket,
                COUNT(id)::int AS count
         FROM events
         WHERE workspace_id = $1${sourceHourTime}
         GROUP BY source_id, hour_bucket`,
        sourceHourParams,
      ),
      db.query(
        `SELECT
           ep.id, ep.url, ep.name, ep.notes, ep.active,
           ep.circuit_state, ep.drain_policy, ep.max_in_flight,
           ep.rate_limit_count, ep.rate_limit_window_sec,
           ep.batch_size, ep.batch_window_ms,
           COUNT(d.id)::int AS total_deliveries,
           COUNT(CASE WHEN d.created_at >= $1::timestamptz THEN 1 END)::int AS deliveries_24h,
           COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
           COUNT(CASE WHEN d.status = 'pending' THEN 1 END)::int AS pending_count,
           COUNT(CASE WHEN d.status = 'retrying' THEN 1 END)::int AS retrying_count,
           COUNT(CASE WHEN d.status = 'failed' THEN 1 END)::int AS failed_count,
           COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead_count,
           MAX(COALESCE(d.completed_at, d.created_at)) AS last_delivery_at,
           (SELECT d2.last_error FROM deliveries d2 WHERE d2.endpoint_id = ep.id AND d2.last_error IS NOT NULL ORDER BY COALESCE(d2.completed_at, d2.created_at) DESC LIMIT 1) AS last_error
         FROM endpoints ep
         LEFT JOIN deliveries d ON d.endpoint_id = ep.id${endpointJoinTime}
         WHERE ep.workspace_id = $2
         GROUP BY ep.id
         ORDER BY COUNT(d.id) DESC, ep.url ASC`,
        endpointParams,
      ),
      db.query(
        `SELECT d.endpoint_id,
                ${deliveryHourBucket} AS hour_bucket,
                COUNT(d.id)::int AS count
         FROM deliveries d
         JOIN endpoints ep ON ep.id = d.endpoint_id
         WHERE ep.workspace_id = $1${endpointHourTime}
         GROUP BY d.endpoint_id, hour_bucket`,
        endpointHourParams,
      ),
    ]);

    const srcDelMap = new Map<string, any>();
    for (const row of sourceDeliveriesRes.rows) srcDelMap.set(row.source_id, row);

    const srcHourMap = new Map<string, Map<string, number>>();
    for (const row of sourceHoursRes.rows) {
      let m = srcHourMap.get(row.source_id);
      if (!m) {
        m = new Map();
        srcHourMap.set(row.source_id, m);
      }
      m.set(row.hour_bucket, Number(row.count));
    }

    const epHourMap = new Map<string, Map<string, number>>();
    for (const row of endpointHoursRes.rows) {
      let m = epHourMap.get(row.endpoint_id);
      if (!m) {
        m = new Map();
        epHourMap.set(row.endpoint_id, m);
      }
      m.set(row.hour_bucket, Number(row.count));
    }

    const templateBuckets = buildEmptyBuckets(range);

    const sources = sourcesRes.rows
      .map((s: any) => {
        const del = srcDelMap.get(s.id) ?? {};
        const successCount = Number(del.success_count ?? 0);
        const failedCount = Number(del.failed_count ?? 0);
        const retryingCount = Number(del.retrying_count ?? 0);
        const deadCount = Number(del.dead_count ?? 0);
        const pendingCount = Number(del.pending_count ?? 0);
        const hMap = srcHourMap.get(s.id);
        const totalEvents = Number(s.total_events ?? 0);
        return {
          id: s.id,
          name: s.name,
          provider: s.provider,
          active: Number(s.active) === 1,
          has_signing_secret: Number(s.has_signing_secret) === 1,
          auth_token_count: Number(s.auth_token_count ?? 0),
          rate_limit_count: s.rate_limit_count ?? null,
          rate_limit_window_sec: s.rate_limit_window_sec ?? null,
          endpoint_count: Number(s.endpoint_count ?? 0),
          total_events: totalEvents,
          events_today: Number(s.events_today ?? 0),
          events_24h: range.bounded ? totalEvents : Number(s.events_24h ?? 0),
          invalid_signatures: Number(s.invalid_signatures ?? 0),
          total_deliveries: Number(del.total_deliveries ?? 0),
          success_count: successCount,
          pending_count: pendingCount,
          retrying_count: retryingCount,
          failed_count: failedCount,
          dead_count: deadCount,
          success_rate: calcSuccessRate(successCount, failedCount + retryingCount, deadCount),
          last_event_at: toIso(s.last_event_at),
          sparkline_24h: templateBuckets.map((b) => ({
            hour: b.hour,
            count: hMap?.get(b.hour) ?? 0,
          })),
        };
      })
      .filter((s) => {
        if (typeFilter === 'endpoint') return false;
        if (!search) return true;
        return s.name.toLowerCase().includes(search) || s.provider.toLowerCase().includes(search);
      });

    const endpoints = endpointsRes.rows
      .map((ep: any) => {
        const successCount = Number(ep.success_count ?? 0);
        const failedCount = Number(ep.failed_count ?? 0);
        const retryingCount = Number(ep.retrying_count ?? 0);
        const deadCount = Number(ep.dead_count ?? 0);
        const pendingCount = Number(ep.pending_count ?? 0);
        const hMap = epHourMap.get(ep.id);
        const totalDeliveries = Number(ep.total_deliveries ?? 0);
        return {
          id: ep.id,
          url: ep.url,
          name: ep.name ?? null,
          notes: ep.notes ?? null,
          source_id: null,
          source_name: null,
          active: Number(ep.active) === 1,
          circuit_state: ep.circuit_state,
          drain_policy: ep.drain_policy,
          max_in_flight: ep.max_in_flight ?? null,
          rate_limit_count: ep.rate_limit_count ?? null,
          rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
          batch_size: ep.batch_size ?? null,
          batch_window_ms: ep.batch_window_ms ?? null,
          total_deliveries: totalDeliveries,
          deliveries_24h: range.bounded ? totalDeliveries : Number(ep.deliveries_24h ?? 0),
          success_count: successCount,
          pending_count: pendingCount,
          retrying_count: retryingCount,
          failed_count: failedCount,
          dead_count: deadCount,
          success_rate: calcSuccessRate(successCount, failedCount + retryingCount, deadCount),
          last_delivery_at: toIso(ep.last_delivery_at),
          last_error: ep.last_error ?? null,
          sparkline_24h: templateBuckets.map((b) => ({
            hour: b.hour,
            count: hMap?.get(b.hour) ?? 0,
          })),
        };
      })
      .filter((ep) => {
        if (typeFilter === 'source') return false;
        if (!search) return true;
        return (
          ep.url.toLowerCase().includes(search) ||
          (ep.name ?? '').toLowerCase().includes(search) ||
          (ep.notes ?? '').toLowerCase().includes(search) ||
          (ep.source_name ?? '').toLowerCase().includes(search) ||
          (ep.drain_policy ?? '').toLowerCase().includes(search)
        );
      });

    return { sources, endpoints, range_from: range.from, range_to: range.to, bucket: range.grain };
  });

  // GET /api/stats/sources/:id — detailed drill-down stats for a single source
  fastify.get('/sources/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const range = readRange(request.query, reply);
    if (!range) return;

    const sourceRes = await db.query(
      `SELECT id, name, provider, active, rate_limit_count, rate_limit_window_sec,
              CASE WHEN signing_secret IS NOT NULL AND signing_secret != '' THEN 1 ELSE 0 END AS has_signing_secret,
              created_at
       FROM sources WHERE id = $1`,
      [id],
    );
    const source = sourceRes.rows[0];
    if (!source) {
      return reply.status(404).send({ error: 'Source not found' });
    }

    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const summaryParams: unknown[] = [id, last24h];
    const summaryTime = appendTimeFilter('e.received_at', range, summaryParams);
    const hourParams: unknown[] = [id];
    const hourTime = chartWindowFilter('received_at', range, hourParams);
    const typeParams: unknown[] = [id];
    const typeTime = appendTimeFilter('received_at', range, typeParams);
    const recentParams: unknown[] = [id];
    const recentTime = appendTimeFilter('received_at', range, recentParams);
    const linkedParams: unknown[] = [id];
    const linkedTime = appendTimeFilter('e.received_at', range, linkedParams);
    const hourBucket = bucketSql('received_at', range.grain);

    const [summaryRes, hoursRes, typesRes, linkedEpsRes, recentEventsRes] = await Promise.all([
      db.query(
        `SELECT
           COUNT(DISTINCT e.id)::int AS total_events,
           COUNT(DISTINCT CASE WHEN e.received_at >= $2::timestamptz THEN e.id END)::int AS events_24h,
           COUNT(DISTINCT CASE WHEN e.signature_valid = 0 THEN e.id END)::int AS invalid_signatures,
           COUNT(d.id)::int AS total_deliveries,
           COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
           COUNT(CASE WHEN d.status = 'pending' THEN 1 END)::int AS pending_count,
           COUNT(CASE WHEN d.status = 'retrying' THEN 1 END)::int AS retrying_count,
           COUNT(CASE WHEN d.status = 'failed' THEN 1 END)::int AS failed_count,
           COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead_count
         FROM events e
         LEFT JOIN deliveries d ON d.event_id = e.id
         WHERE e.source_id = $1${summaryTime}`,
        summaryParams,
      ),
      db.query(
        `SELECT ${hourBucket} AS hour_bucket,
                COUNT(id)::int AS count
         FROM events
         WHERE source_id = $1${hourTime}
         GROUP BY hour_bucket`,
        hourParams,
      ),
      db.query(
        `SELECT COALESCE(event_type, '(unspecified)') AS type, COUNT(id)::int AS count
         FROM events
         WHERE source_id = $1${typeTime}
         GROUP BY type
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        typeParams,
      ),
      db.query(
        `SELECT ep.id, ep.url, ep.name, ep.active, ep.circuit_state,
                COUNT(d.id)::int AS total_deliveries,
                COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
                COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END)::int AS queued_count,
                COUNT(CASE WHEN d.status IN ('failed', 'dead') THEN 1 END)::int AS error_count
         FROM endpoints ep
         LEFT JOIN events e ON e.source_id = $1${linkedTime}
         LEFT JOIN deliveries d ON d.event_id = e.id AND d.endpoint_id = ep.id
         WHERE EXISTS (
           SELECT 1 FROM router_sources rs
           JOIN router_endpoints re ON re.router_id = rs.router_id
           WHERE rs.source_id = $1 AND re.endpoint_id = ep.id
         )
         GROUP BY ep.id
         ORDER BY COUNT(d.id) DESC`,
        linkedParams,
      ),
      db.query(
        `SELECT id, event_type, signature_valid, received_at
         FROM events
         WHERE source_id = $1${recentTime}
         ORDER BY received_at DESC
         LIMIT 10`,
        recentParams,
      ),
    ]);

    const buckets = fillBuckets(buildEmptyBuckets(range), hoursRes.rows);
    const s = summaryRes.rows[0] ?? {};
    const totalEvents = Number(s.total_events ?? 0);
    return {
      source: {
        ...source,
        active: Number(source.active) === 1,
        has_signing_secret: Number(source.has_signing_secret) === 1,
        created_at: toIso(source.created_at),
      },
      summary: {
        total_events: totalEvents,
        events_24h: range.bounded ? totalEvents : Number(s.events_24h ?? 0),
        invalid_signatures: Number(s.invalid_signatures ?? 0),
        total_deliveries: Number(s.total_deliveries ?? 0),
        success_count: Number(s.success_count ?? 0),
        pending_count: Number(s.pending_count ?? 0),
        retrying_count: Number(s.retrying_count ?? 0),
        failed_count: Number(s.failed_count ?? 0),
        dead_count: Number(s.dead_count ?? 0),
        success_rate: calcSuccessRate(
          Number(s.success_count ?? 0),
          Number(s.failed_count ?? 0) + Number(s.retrying_count ?? 0),
          Number(s.dead_count ?? 0),
        ),
      },
      events_per_hour: buckets,
      top_event_types: typesRes.rows.map((r: any) => ({ type: r.type, count: Number(r.count) })),
      endpoints: linkedEpsRes.rows.map((ep: any) => ({
        ...ep,
        active: Number(ep.active) === 1,
      })),
      recent_events: recentEventsRes.rows.map((ev: any) => ({
        ...ev,
        received_at: toIso(ev.received_at),
      })),
    };
  });

  // GET /api/stats/endpoints/:id — detailed drill-down stats for a single endpoint
  fastify.get('/endpoints/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const range = readRange(request.query, reply);
    if (!range) return;

    const epRes = await db.query(
      `SELECT ep.*
       FROM endpoints ep
       WHERE ep.id = $1`,
      [id],
    );
    const ep = epRes.rows[0];
    if (!ep) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }

    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const summaryParams: unknown[] = [id, last24h];
    const summaryTime = appendTimeFilter('created_at', range, summaryParams);
    const hourParams: unknown[] = [id];
    const hourTime = chartWindowFilter('created_at', range, hourParams);
    const codeParams: unknown[] = [id];
    const codeTime = appendTimeFilter('created_at', range, codeParams);
    const typeParams: unknown[] = [id];
    const typeTime = appendTimeFilter('d.created_at', range, typeParams);
    const recentParams: unknown[] = [id];
    const recentTime = appendTimeFilter('d.created_at', range, recentParams);
    const hourBucket = bucketSql('created_at', range.grain);

    const [summaryRes, hoursRes, statusCodesRes, typesRes, recentDeliveriesRes] = await Promise.all([
      db.query(
        `SELECT
           COUNT(id)::int AS total_deliveries,
           COUNT(CASE WHEN created_at >= $2::timestamptz THEN 1 END)::int AS deliveries_24h,
           COUNT(CASE WHEN status = 'success' THEN 1 END)::int AS success_count,
           COUNT(CASE WHEN status = 'pending' THEN 1 END)::int AS pending_count,
           COUNT(CASE WHEN status = 'retrying' THEN 1 END)::int AS retrying_count,
           COUNT(CASE WHEN status = 'failed' THEN 1 END)::int AS failed_count,
           COUNT(CASE WHEN status = 'dead' THEN 1 END)::int AS dead_count
         FROM deliveries
         WHERE endpoint_id = $1${summaryTime}`,
        summaryParams,
      ),
      db.query(
        `SELECT ${hourBucket} AS hour_bucket,
                COUNT(id)::int AS count
         FROM deliveries
         WHERE endpoint_id = $1${hourTime}
         GROUP BY hour_bucket`,
        hourParams,
      ),
      db.query(
        `SELECT COALESCE(last_status_code::text, 'no_response') AS code, COUNT(id)::int AS count
         FROM deliveries
         WHERE endpoint_id = $1 AND status IN ('success', 'failed', 'dead', 'retrying')${codeTime}
         GROUP BY code
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        codeParams,
      ),
      db.query(
        `SELECT COALESCE(ev.event_type, '(unspecified)') AS type, COUNT(d.id)::int AS count
         FROM deliveries d
         JOIN events ev ON d.event_id = ev.id
         WHERE d.endpoint_id = $1${typeTime}
         GROUP BY type
         ORDER BY COUNT(d.id) DESC
         LIMIT 10`,
        typeParams,
      ),
      db.query(
        `SELECT d.id, d.event_id, d.status, d.attempts, d.last_status_code, d.last_error,
                d.created_at, d.completed_at, ev.event_type
         FROM deliveries d
         JOIN events ev ON d.event_id = ev.id
         WHERE d.endpoint_id = $1${recentTime}
         ORDER BY d.created_at DESC
         LIMIT 10`,
        recentParams,
      ),
    ]);

    const buckets = fillBuckets(buildEmptyBuckets(range), hoursRes.rows);
    const s = summaryRes.rows[0] ?? {};
    const totalDeliveries = Number(s.total_deliveries ?? 0);
    return {
      endpoint: {
        id: ep.id,
        url: ep.url,
        name: ep.name ?? null,
        notes: ep.notes ?? null,
        source_id: null,
        source_name: null,
        active: Number(ep.active) === 1,
        circuit_state: ep.circuit_state,
        drain_policy: ep.drain_policy,
        max_in_flight: ep.max_in_flight ?? null,
        rate_limit_count: ep.rate_limit_count ?? null,
        rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
        batch_size: ep.batch_size ?? null,
        batch_window_ms: ep.batch_window_ms ?? null,
        created_at: toIso(ep.created_at),
      },
      summary: {
        total_deliveries: totalDeliveries,
        deliveries_24h: range.bounded ? totalDeliveries : Number(s.deliveries_24h ?? 0),
        success_count: Number(s.success_count ?? 0),
        pending_count: Number(s.pending_count ?? 0),
        retrying_count: Number(s.retrying_count ?? 0),
        failed_count: Number(s.failed_count ?? 0),
        dead_count: Number(s.dead_count ?? 0),
        success_rate: calcSuccessRate(
          Number(s.success_count ?? 0),
          Number(s.failed_count ?? 0) + Number(s.retrying_count ?? 0),
          Number(s.dead_count ?? 0),
        ),
      },
      deliveries_per_hour: buckets,
      status_codes: statusCodesRes.rows.map((r: any) => ({ code: r.code, count: Number(r.count) })),
      top_event_types: typesRes.rows.map((r: any) => ({ type: r.type, count: Number(r.count) })),
      recent_deliveries: recentDeliveriesRes.rows.map((d: any) => ({
        ...d,
        created_at: toIso(d.created_at),
        completed_at: toIso(d.completed_at),
      })),
    };
  });
};
