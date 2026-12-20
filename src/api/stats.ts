import type { FastifyPluginAsync } from 'fastify';
import type { Stats } from '../types/index.js';

export const statsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/stats
  fastify.get('/', async () => {
    const todayStr = `${new Date().toISOString().split('T')[0]}T00:00:00.000Z`;
    const last24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    const [eventCountsRes, deliveryRes, hoursRes, topSourcesRes, topTypesRes] = await Promise.all([
      db.query<{ total: string; today: string }>(
        `SELECT COUNT(id)::text AS total,
                COUNT(CASE WHEN received_at >= $1::timestamptz THEN 1 END)::text AS today
         FROM events`,
        [todayStr],
      ),
      db.query<{ status: string; count: string }>(
        'SELECT status, COUNT(id)::text AS count FROM deliveries GROUP BY status',
      ),
      db.query<{ hour_bucket: string; count: string }>(
        `SELECT to_char(date_trunc('hour', received_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00') AS hour_bucket,
                COUNT(id)::text AS count
         FROM events
         WHERE received_at >= $1::timestamptz
         GROUP BY hour_bucket
         ORDER BY hour_bucket ASC`,
        [last24h],
      ),
      db.query<{ name: string; count: string }>(
        `SELECT s.name, COUNT(e.id)::text AS count
         FROM events e JOIN sources s ON e.source_id = s.id
         GROUP BY s.name
         ORDER BY COUNT(e.id) DESC
         LIMIT 5`,
      ),
      db.query<{ type: string; count: string }>(
        `SELECT event_type AS type, COUNT(id)::text AS count
         FROM events
         WHERE event_type IS NOT NULL
         GROUP BY event_type
         ORDER BY COUNT(id) DESC
         LIMIT 10`,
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

    const denom = successfulDeliveries + deadDeliveries + failedDeliveries;
    const successRate =
      denom > 0 ? Math.round((successfulDeliveries / denom) * 1000) / 10 : 100.0;

    const activeHours: { hour: string; count: number }[] = [];
    for (let i = 23; i >= 0; i--) {
      const d = new Date(Date.now() - i * 3600 * 1000);
      d.setUTCMinutes(0, 0, 0);
      activeHours.push({ hour: d.toISOString().replace('T', ' ').substring(0, 16), count: 0 });
    }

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
      success_rate: successRate,
      events_per_hour: activeHours,
      top_sources: topSourcesRes.rows.map((r) => ({ name: r.name, count: Number(r.count) })),
      top_event_types: topTypesRes.rows.map((r) => ({ type: r.type, count: Number(r.count) })),
    };

    return stats;
  });
};
