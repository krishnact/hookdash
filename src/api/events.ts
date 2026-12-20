import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import type { EventWithSource, PaginatedResponse, Delivery } from '../types/index.js';
import { deliveryEvents } from '../delivery/worker.js';
import { withTransaction } from '../db/connection.js';

export const eventRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/events
  fastify.get('/', async (request) => {
    const query = request.query as any;
    const page = Math.max(1, parseInt(query.page) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(query.per_page) || 20));
    const offset = (page - 1) * perPage;

    const conditions: string[] = [];
    const params: unknown[] = [];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    if (query.source) {
      conditions.push(`s.name = ${addParam(query.source)}`);
    }
    if (query.event_type) {
      conditions.push(`e.event_type = ${addParam(query.event_type)}`);
    }
    if (query.status) {
      conditions.push(`EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.status = ${addParam(query.status)})`);
    }
    if (query.from) {
      conditions.push(`e.received_at >= ${addParam(query.from)}::timestamptz`);
    }
    if (query.to) {
      conditions.push(`e.received_at <= ${addParam(query.to)}::timestamptz`);
    }
    if (query.search) {
      const p = addParam(`%${query.search}%`);
      conditions.push(`(e.body ILIKE ${p} OR e.event_type ILIKE ${p} OR e.id ILIKE ${p})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalRes = await db.query<{ count: string }>(
      `SELECT COUNT(DISTINCT e.id)::text AS count
       FROM events e
       JOIN sources s ON e.source_id = s.id
       ${whereClause}`,
      params,
    );
    const total = Number(totalRes.rows[0]?.count ?? 0);

    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    const eventsRes = await db.query(
      `SELECT e.id, e.event_type, e.received_at, e.signature_valid,
              s.name AS source_name, s.provider AS source_provider,
              COUNT(d.id)::int AS delivery_count,
              COUNT(CASE WHEN d.status = 'success' THEN 1 END)::int AS success_count,
              COUNT(CASE WHEN d.status IN ('failed', 'retrying', 'dead') THEN 1 END)::int AS failed_count
       FROM events e
       JOIN sources s ON e.source_id = s.id
       LEFT JOIN deliveries d ON d.event_id = e.id
       ${whereClause}
       GROUP BY e.id, s.name, s.provider
       ORDER BY e.received_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, perPage, offset],
    );

    const events = eventsRes.rows.map((ev: any) => ({
      ...ev,
      received_at: ev.received_at instanceof Date ? ev.received_at.toISOString() : ev.received_at,
    })) as EventWithSource[];

    const response: PaginatedResponse<EventWithSource> = {
      data: events,
      total,
      page,
      per_page: perPage,
      total_pages: Math.ceil(total / perPage),
    };
    return response;
  });

  // GET /api/events/:id
  fastify.get('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const eventRes = await db.query(
      `SELECT e.*, s.name AS source_name, s.provider AS source_provider
       FROM events e
       JOIN sources s ON e.source_id = s.id
       WHERE e.id = $1`,
      [id],
    );
    const event = eventRes.rows[0];
    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    const delRes = await db.query(
      `SELECT d.*, e.url AS endpoint_url
       FROM deliveries d
       JOIN endpoints e ON d.endpoint_id = e.id
       WHERE d.event_id = $1
       ORDER BY d.created_at ASC`,
      [id],
    );

    const deliveries = delRes.rows.map((d: any) => ({
      ...d,
      next_retry_at: d.next_retry_at instanceof Date ? d.next_retry_at.toISOString() : d.next_retry_at,
      created_at: d.created_at instanceof Date ? d.created_at.toISOString() : d.created_at,
      completed_at: d.completed_at instanceof Date ? d.completed_at.toISOString() : d.completed_at,
      locked_at: d.locked_at instanceof Date ? d.locked_at.toISOString() : d.locked_at,
    })) as Delivery[];

    return {
      ...event,
      received_at: event.received_at instanceof Date ? event.received_at.toISOString() : event.received_at,
      deliveries,
    };
  });

  // POST /api/events/:id/replay
  fastify.post('/:id/replay', async (request, reply) => {
    const { id } = request.params as { id: string };

    const eventRes = await db.query('SELECT id, source_id FROM events WHERE id = $1', [id]);
    const event = eventRes.rows[0];
    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    const epRes = await db.query<{ id: string }>(
      'SELECT id FROM endpoints WHERE (source_id = $1 OR source_id IS NULL) AND active = 1',
      [event.source_id],
    );

    const newDeliveryIds: string[] = [];
    await withTransaction(async (client) => {
      for (const ep of epRes.rows) {
        const deliveryId = `del_${nanoid(12)}`;
        await client.query(
          `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempts)
           VALUES ($1, $2, $3, 'pending', 0)`,
          [deliveryId, id, ep.id],
        );
        newDeliveryIds.push(deliveryId);
      }
      if (newDeliveryIds.length > 0) {
        await client.query("SELECT pg_notify('hookdash_queue_wake', $1)", [id]);
      }
    });

    if (newDeliveryIds.length > 0) {
      deliveryEvents.emit('queue:wake');
    }

    return {
      success: true,
      message: `Requeued ${newDeliveryIds.length} deliveries`,
      delivery_ids: newDeliveryIds,
    };
  });

  // DELETE /api/events/:id
  fastify.delete('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await db.query('DELETE FROM events WHERE id = $1', [id]);
    if ((result.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Event not found' });
    }
    return { success: true };
  });
};
