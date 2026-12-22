import type { FastifyPluginAsync } from 'fastify';
import type { Stats } from '../types/index.js';
import { requireWorkspace } from '../workspaces.js';

function buildEmpty24hBuckets(): { hour: string; count: number }[] {
  const buckets: { hour: string; count: number }[] = [];
  for (let i = 23; i >= 0; i--) {
    const d = new Date(Date.now() - i * 3600 * 1000);
    d.setUTCMinutes(0, 0, 0);
    buckets.push({ hour: d.toISOString().replace('T', ' ').substring(0, 16), count: 0 });
  }
  return buckets;
}

function calcSuccessRate(success: number, failed: number, dead: number): number {
  const denom = success + failed + dead;
  return denom > 0 ? Math.round((success / denom) * 1000) / 10 : 100.0;
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export const statsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/stats
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const todayStr = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    const [eventCountsRes, deliveryRes, hoursRes, topSourcesRes, topTypesRes] = await Promise.all([
      db.query<{ total: string; today: string }>(
        `SELECT COUNT(id)::text AS total,
                COUNT(CASE WHEN received_at >= $1::timestamptz THEN 1 END)::text AS today
         FROM events
         WHERE workspace_id = $2`,
        [todayStr, ws.id],
      ),
      db.query<{ status: string; count: string }>(
        `SELECT d.status, COUNT(d.id)::text AS count
         FROM deliveries d
         JOIN events e ON e.id = d.event_id
         WHERE e.workspace_id = $1
         GROUP BY d.status`,
        [ws.id],
      ),
      db.query<{ hour_bucket: string; count: string }>(
        `SELECT to_char(date_trunc('hour', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(id)::text AS count
         FROM events
         WHERE workspace_id = $1 AND received_at >= $2::timestamptz
         GROUP BY hour_bucket
         ORDER BY hour_bucket ASC`,
        [ws.id, last24h],
      ),
      db.query<{ name: string; count: string }>(
        `SELECT s.name, COUNT(e.id)::text AS count
         FROM events e JOIN sources s ON e.source_id = s.id
         WHERE e.workspace_id = $1
         GROUP BY s.name
         ORDER BY COUNT(e.id) DESC
         LIMIT 5`,
        [ws.id],
      ),
      db.query<{ type: string; count: string }>(
        `SELECT event_type AS type, COUNT(id)::text AS count
         FROM events
         WHERE workspace_id = $1 AND event_type IS NOT NULL
         GROUP BY event_type
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        [ws.id],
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

    const activeHours = buildEmpty24hBuckets();
    for (const dbHour of hoursRes.rows) {
      const match = activeHours.find((h) => h.hour === dbHour.hour_bucket);
      if (match) match.count = Number(dbHour.count);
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
      events_per_hour: activeHours,
      top_sources: topSourcesRes.rows.map((r) => ({ name: r.name, count: Number(r.count) })),
      top_event_types: topTypesRes.rows.map((r) => ({ type: r.type, count: Number(r.count) })),
    };

    return stats;
  });

  // GET /api/stats/breakdown — per-source & per-endpoint metrics with 24h sparklines
  fastify.get('/breakdown', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const query = (request.query ?? {}) as { search?: string; type?: string };
    const search = (query.search ?? '').trim().toLowerCase();
    const typeFilter = query.type === 'source' || query.type === 'endpoint' ? query.type : 'all';

    const todayStr = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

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
         LEFT JOIN events e ON e.source_id = s.id
         WHERE s.workspace_id = $3
         GROUP BY s.id
         ORDER BY COUNT(e.id) DESC, s.name ASC`,
        [todayStr, last24h, ws.id],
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
         WHERE e.workspace_id = $1
         GROUP BY e.source_id`,
        [ws.id],
      ),
      db.query(
        `SELECT source_id,
                to_char(date_trunc('hour', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(id)::int AS count
         FROM events
         WHERE workspace_id = $1 AND received_at >= $2::timestamptz
         GROUP BY source_id, hour_bucket`,
        [ws.id, last24h],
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
         LEFT JOIN deliveries d ON d.endpoint_id = ep.id
         WHERE ep.workspace_id = $2
         GROUP BY ep.id
         ORDER BY COUNT(d.id) DESC, ep.url ASC`,
        [last24h, ws.id],
      ),
      db.query(
        `SELECT d.endpoint_id,
                to_char(date_trunc('hour', d.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(d.id)::int AS count
         FROM deliveries d
         JOIN endpoints ep ON ep.id = d.endpoint_id
         WHERE ep.workspace_id = $1 AND d.created_at >= $2::timestamptz
         GROUP BY d.endpoint_id, hour_bucket`,
        [ws.id, last24h],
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

    const templateBuckets = buildEmpty24hBuckets();

    const sources = sourcesRes.rows
      .map((s: any) => {
        const del = srcDelMap.get(s.id) ?? {};
        const successCount = Number(del.success_count ?? 0);
        const failedCount = Number(del.failed_count ?? 0);
        const retryingCount = Number(del.retrying_count ?? 0);
        const deadCount = Number(del.dead_count ?? 0);
        const pendingCount = Number(del.pending_count ?? 0);
        const hMap = srcHourMap.get(s.id);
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
          total_events: Number(s.total_events ?? 0),
          events_today: Number(s.events_today ?? 0),
          events_24h: Number(s.events_24h ?? 0),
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
          total_deliveries: Number(ep.total_deliveries ?? 0),
          deliveries_24h: Number(ep.deliveries_24h ?? 0),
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

    return { sources, endpoints };
  });

  // GET /api/stats/sources/:id — detailed drill-down stats for a single source
  fastify.get('/sources/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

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
         WHERE e.source_id = $1`,
        [id, last24h],
      ),
      db.query(
        `SELECT to_char(date_trunc('hour', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(id)::int AS count
         FROM events
         WHERE source_id = $1 AND received_at >= $2::timestamptz
         GROUP BY hour_bucket`,
        [id, last24h],
      ),
      db.query(
        `SELECT COALESCE(event_type, '(unspecified)') AS type, COUNT(id)::int AS count
         FROM events
         WHERE source_id = $1
         GROUP BY type
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        [id],
      ),
      db.query(
        `SELECT ep.id, ep.url, ep.name, ep.active, ep.circuit_state,
                COUNT(d.id)::int AS total_deliveries,
                COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
                COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END)::int AS queued_count,
                COUNT(CASE WHEN d.status IN ('failed', 'dead') THEN 1 END)::int AS error_count
         FROM endpoints ep
         LEFT JOIN deliveries d ON d.endpoint_id = ep.id
         WHERE EXISTS (
           SELECT 1 FROM router_sources rs
           JOIN router_endpoints re ON re.router_id = rs.router_id
           WHERE rs.source_id = $1 AND re.endpoint_id = ep.id
         )
         GROUP BY ep.id
         ORDER BY COUNT(d.id) DESC`,
        [id],
      ),
      db.query(
        `SELECT id, event_type, signature_valid, received_at
         FROM events
         WHERE source_id = $1
         ORDER BY received_at DESC
         LIMIT 10`,
        [id],
      ),
    ]);

    const buckets = buildEmpty24hBuckets();
    for (const row of hoursRes.rows) {
      const m = buckets.find((b) => b.hour === row.hour_bucket);
      if (m) m.count = Number(row.count);
    }

    const s = summaryRes.rows[0] ?? {};
    return {
      source: {
        ...source,
        active: Number(source.active) === 1,
        has_signing_secret: Number(source.has_signing_secret) === 1,
        created_at: toIso(source.created_at),
      },
      summary: {
        total_events: Number(s.total_events ?? 0),
        events_24h: Number(s.events_24h ?? 0),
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
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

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
         WHERE endpoint_id = $1`,
        [id, last24h],
      ),
      db.query(
        `SELECT to_char(date_trunc('hour', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(id)::int AS count
         FROM deliveries
         WHERE endpoint_id = $1 AND created_at >= $2::timestamptz
         GROUP BY hour_bucket`,
        [id, last24h],
      ),
      db.query(
        `SELECT COALESCE(last_status_code::text, 'no_response') AS code, COUNT(id)::int AS count
         FROM deliveries
         WHERE endpoint_id = $1 AND status IN ('success', 'failed', 'dead', 'retrying')
         GROUP BY code
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
        [id],
      ),
      db.query(
        `SELECT COALESCE(ev.event_type, '(unspecified)') AS type, COUNT(d.id)::int AS count
         FROM deliveries d
         JOIN events ev ON d.event_id = ev.id
         WHERE d.endpoint_id = $1
         GROUP BY type
         ORDER BY COUNT(d.id) DESC
         LIMIT 10`,
        [id],
      ),
      db.query(
        `SELECT d.id, d.event_id, d.status, d.attempts, d.last_status_code, d.last_error,
                d.created_at, d.completed_at, ev.event_type
         FROM deliveries d
         JOIN events ev ON d.event_id = ev.id
         WHERE d.endpoint_id = $1
         ORDER BY d.created_at DESC
         LIMIT 10`,
        [id],
      ),
    ]);

    const buckets = buildEmpty24hBuckets();
    for (const row of hoursRes.rows) {
      const m = buckets.find((b) => b.hour === row.hour_bucket);
      if (m) m.count = Number(row.count);
    }

    const s = summaryRes.rows[0] ?? {};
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
        total_deliveries: Number(s.total_deliveries ?? 0),
        deliveries_24h: Number(s.deliveries_24h ?? 0),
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
