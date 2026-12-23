import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import type { EventWithSource, PaginatedResponse, Delivery, DeliveryAttempt } from '../types/index.js';
import { parseStoredHeaders } from '../delivery/attempt-log.js';
import { deliveryEvents } from '../delivery/worker.js';
import { withTransaction } from '../db/connection.js';

import {
  normalizePayloadFilters,
  parsePathSegments,
  PAYLOAD_FILTER_OPS,
  type PayloadFieldFilter,
} from '../delivery/payload-filter.js';
import { requireWorkspace } from '../workspaces.js';
import { resolveEventRoutes } from '../routing.js';
import { dispatchEventDeliveries } from '../delivery/router-dispatch.js';
import { reprocessTransformFailed } from '../delivery/transform-failure.js';

export interface EventFilterInput {
  source?: string | string[];
  endpoint_id?: string | string[];
  event_type?: string;
  status?: string | string[];
  from?: string;
  to?: string;
  search?: string;
  payload_path?: string;
  payload_op?: string;
  payload_value?: string;
  payload_filter?: PayloadFieldFilter[] | string;
}

function parseMultiParam(input: string | string[] | undefined): string[] {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : [input];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

const multiStringSchema = z.union([z.string(), z.array(z.string().min(1))]).optional();

const payloadFilterItemSchema = z.object({
  path: z.string().min(1).max(200),
  op: z.enum(PAYLOAD_FILTER_OPS).default('eq'),
  value: z.string().max(1000).optional(),
});

const filtersSchema = z
  .object({
    source: multiStringSchema,
    endpoint_id: multiStringSchema,
    event_type: z.string().optional(),
    status: multiStringSchema,
    from: z.string().optional(),
    to: z.string().optional(),
    search: z.string().optional(),
    payload_path: z.string().optional(),
    payload_op: z.string().optional(),
    payload_value: z.string().optional(),
    payload_filter: z.union([z.array(payloadFilterItemSchema).max(20), z.string()]).optional(),
  })
  .optional();

const bulkCancelSchema = z.object({
  ids: z.array(z.string().min(1)).max(10_000).optional(),
  all_matching: z.boolean().optional(),
  filters: filtersSchema,
  mode: z.enum(['mark_dead', 'delete_deliveries', 'delete_events']).default('mark_dead'),
});

const bulkRetrySchema = z.object({
  ids: z.array(z.string().min(1)).max(10_000).optional(),
  all_matching: z.boolean().optional(),
  filters: filtersSchema,
});

export function buildEventFilterClause(
  query: EventFilterInput & { workspace_id?: string },
  initialParams: unknown[] = [],
): { whereClause: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [...initialParams];
  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (query.workspace_id) {
    conditions.push(`e.workspace_id = ${addParam(query.workspace_id)}`);
  }

  const sources = parseMultiParam(query.source);
  if (sources.length === 1) {
    conditions.push(`s.name = ${addParam(sources[0])}`);
  } else if (sources.length > 1) {
    conditions.push(`s.name = ANY(${addParam(sources)}::text[])`);
  }

  if (query.event_type) {
    conditions.push(`e.event_type = ${addParam(query.event_type)}`);
  }

  const statuses = parseMultiParam(query.status);
  const endpointIds = parseMultiParam(query.endpoint_id);
  if (statuses.length > 0 || endpointIds.length > 0) {
    const deliveryConds: string[] = ['d.event_id = e.id'];
    if (statuses.length === 1) {
      deliveryConds.push(`d.status = ${addParam(statuses[0])}`);
    } else if (statuses.length > 1) {
      deliveryConds.push(`d.status = ANY(${addParam(statuses)}::text[])`);
    }
    if (endpointIds.length === 1) {
      deliveryConds.push(`d.endpoint_id = ${addParam(endpointIds[0])}`);
    } else if (endpointIds.length > 1) {
      deliveryConds.push(`d.endpoint_id = ANY(${addParam(endpointIds)}::text[])`);
    }
    conditions.push(`EXISTS (SELECT 1 FROM deliveries d WHERE ${deliveryConds.join(' AND ')})`);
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

  // PostgreSQL 16+/19 safe JSONB payload field filters (never crashes on non-JSON bodies)
  const payloadRules = normalizePayloadFilters(query);
  for (const rule of payloadRules) {
    const segments = parsePathSegments(rule.path);
    if (!segments) continue;
    const pathParam = addParam(segments);

    switch (rule.op) {
      case 'exists':
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND (e.body::jsonb #> ${pathParam}::text[]) IS NOT NULL)`,
        );
        break;
      case 'not_exists':
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND (e.body::jsonb #> ${pathParam}::text[]) IS NULL)`,
        );
        break;
      case 'eq': {
        const valParam = addParam(rule.value ?? '');
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND (e.body::jsonb #>> ${pathParam}::text[]) = ${valParam})`,
        );
        break;
      }
      case 'neq': {
        const valParam = addParam(rule.value ?? '');
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND (e.body::jsonb #>> ${pathParam}::text[]) IS DISTINCT FROM ${valParam})`,
        );
        break;
      }
      case 'contains': {
        const valParam = addParam(`%${rule.value ?? ''}%`);
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND (e.body::jsonb #>> ${pathParam}::text[]) ILIKE ${valParam})`,
        );
        break;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const num = Number(rule.value);
        if (!Number.isFinite(num)) break;
        const sqlOp =
          rule.op === 'gt' ? '>' : rule.op === 'gte' ? '>=' : rule.op === 'lt' ? '<' : '<=';
        const valParam = addParam(num);
        conditions.push(
          `(pg_input_is_valid(e.body, 'jsonb') AND pg_input_is_valid(e.body::jsonb #>> ${pathParam}::text[], 'numeric') AND (e.body::jsonb #>> ${pathParam}::text[])::numeric ${sqlOp} ${valParam}::numeric)`,
        );
        break;
      }
    }
  }

  return {
    whereClause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

function buildTargetEventsSql(
  input: { ids?: string[]; all_matching?: boolean; filters?: EventFilterInput },
  workspaceId: string,
): { sql: string; params: unknown[] } | null {
  if (input.all_matching) {
    const { whereClause, params } = buildEventFilterClause({
      ...(input.filters ?? {}),
      workspace_id: workspaceId,
    });
    return {
      sql: `SELECT e.id, e.source_id, e.workspace_id FROM events e JOIN sources s ON e.source_id = s.id ${whereClause}`,
      params,
    };
  }
  if (input.ids && input.ids.length > 0) {
    return {
      sql: `SELECT e.id, e.source_id, e.workspace_id FROM events e WHERE e.workspace_id = $1 AND e.id = ANY($2::text[])`,
      params: [workspaceId, input.ids],
    };
  }
  return null;
}

export const eventRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/events
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const query = request.query as any;
    const page = Math.max(1, parseInt(query.page) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(query.per_page) || 20));
    const offset = (page - 1) * perPage;

    const { whereClause, params } = buildEventFilterClause({ ...query, workspace_id: ws.id });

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
              COUNT(CASE WHEN d.status IN ('failed', 'retrying', 'dead') THEN 1 END)::int AS failed_count,
              COUNT(CASE WHEN d.status = 'pending' THEN 1 END)::int AS pending_count,
              COUNT(CASE WHEN d.status = 'retrying' THEN 1 END)::int AS retrying_count,
              COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead_count,
              COUNT(CASE WHEN d.status = 'transform_failed' THEN 1 END)::int AS transform_failed_count,
              COALESCE(
                json_agg(
                  DISTINCT jsonb_build_object(
                    'id', ep.id,
                    'name', NULLIF(BTRIM(ep.name), ''),
                    'url', ep.url
                  )
                ) FILTER (WHERE ep.id IS NOT NULL),
                '[]'::json
              ) AS endpoints,
              MAX(d.completed_at) AS last_completed_at,
              MIN(
                CASE WHEN d.status IN ('pending', 'retrying') THEN
                  COALESCE(GREATEST(d.first_eligible_at, d.next_retry_at), NOW())
                END
              ) AS next_attempt_at,
              COALESCE(
                (
                  SELECT MAX(a.attempted_at)
                  FROM delivery_attempts a
                  INNER JOIN deliveries d_att ON d_att.id = a.delivery_id
                  WHERE d_att.event_id = e.id
                ),
                MAX(CASE WHEN COALESCE(d.attempts, 0) > 0 THEN d.completed_at END)
              ) AS last_attempt_at
       FROM events e
       JOIN sources s ON e.source_id = s.id
       LEFT JOIN deliveries d ON d.event_id = e.id
       LEFT JOIN endpoints ep ON ep.id = d.endpoint_id
       ${whereClause}
       GROUP BY e.id, s.name, s.provider
       ORDER BY e.received_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, perPage, offset],
    );

    const toIso = (value: unknown): string | null => {
      if (value == null) return null;
      if (value instanceof Date) return value.toISOString();
      return String(value);
    };

    const events = eventsRes.rows.map((ev: any) => {
      const receivedAt = toIso(ev.received_at) ?? ev.received_at;
      const lastAttemptAt = toIso(ev.last_attempt_at);
      const nextAttemptAt = toIso(ev.next_attempt_at);
      const lastCompletedAt = toIso(ev.last_completed_at);
      const receivedMs = Date.parse(receivedAt);
      const inProgress = Number(ev.pending_count ?? 0) > 0 || Number(ev.retrying_count ?? 0) > 0;
      let durationMs: number | null = null;
      if (Number(ev.delivery_count ?? 0) > 0 && Number.isFinite(receivedMs)) {
        const endMs = inProgress
          ? Date.now()
          : Date.parse(lastCompletedAt || lastAttemptAt || receivedAt);
        if (Number.isFinite(endMs)) {
          durationMs = Math.max(0, endMs - receivedMs);
        }
      }

      const endpoints = Array.isArray(ev.endpoints)
        ? ev.endpoints
        : typeof ev.endpoints === 'string'
          ? JSON.parse(ev.endpoints)
          : [];

      return {
        ...ev,
        received_at: receivedAt,
        last_attempt_at: lastAttemptAt,
        next_attempt_at: nextAttemptAt,
        last_completed_at: lastCompletedAt,
        duration_ms: durationMs,
        endpoints,
      };
    }) as EventWithSource[];

    const response: PaginatedResponse<EventWithSource> = {
      data: events,
      total,
      page,
      per_page: perPage,
      total_pages: Math.ceil(total / perPage),
    };
    return response;
  });

  // POST /api/events/bulk/cancel — Remove selected (or all filter-matching) events from further processing
  fastify.post('/bulk/cancel', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = bulkCancelSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const target = buildTargetEventsSql(parsed.data, ws.id);
    if (!target) {
      return reply.status(400).send({ error: 'Provide either non-empty ids or all_matching=true.' });
    }

    const { mode } = parsed.data;
    const result = await withTransaction(async (client) => {
      if (mode === 'delete_events') {
        const delRes = await client.query<{ id: string }>(
          `WITH target AS (${target.sql})
           DELETE FROM events e
           USING target t
           WHERE e.id = t.id
           RETURNING e.id`,
          target.params,
        );
        const count = delRes.rowCount ?? 0;
        return {
          matched_events: count,
          affected_events: count,
          affected_deliveries: count,
          skipped_in_flight: 0,
        };
      }

      const metaRes = await client.query<{ matched_events: number; skipped_in_flight: number }>(
        `WITH target AS (${target.sql})
         SELECT
           (SELECT COUNT(*)::int FROM target) AS matched_events,
           (SELECT COUNT(*)::int
            FROM deliveries d
            JOIN target t ON d.event_id = t.id
            WHERE d.status IN ('pending', 'retrying', 'transform_failed')
              AND d.locked_at IS NOT NULL
              AND d.locked_at >= NOW() - INTERVAL '5 minutes') AS skipped_in_flight`,
        target.params,
      );
      const matchedEvents = metaRes.rows[0]?.matched_events ?? 0;
      const skippedInFlight = metaRes.rows[0]?.skipped_in_flight ?? 0;

      if (mode === 'delete_deliveries') {
        const delRes = await client.query<{ event_id: string }>(
          `WITH target AS (${target.sql})
           DELETE FROM deliveries d
           USING target t
           WHERE d.event_id = t.id
             AND d.status IN ('pending', 'retrying', 'transform_failed')
             AND (d.locked_at IS NULL OR d.locked_at < NOW() - INTERVAL '5 minutes')
           RETURNING d.event_id`,
          target.params,
        );
        const affectedEvents = new Set(delRes.rows.map((r) => r.event_id)).size;
        return {
          matched_events: matchedEvents,
          affected_events: affectedEvents,
          affected_deliveries: delRes.rowCount ?? 0,
          skipped_in_flight: skippedInFlight,
        };
      }

      // Default: mark_dead (preserves event payload & delivery history, stops further processing)
      const updRes = await client.query<{ event_id: string }>(
        `WITH target AS (${target.sql})
         UPDATE deliveries d
         SET status = 'dead',
             next_retry_at = NULL,
             locked_by = NULL,
             locked_at = NULL,
             lock_token = NULL,
             last_error = 'Cancelled manually from dashboard',
             completed_at = NOW()
         FROM target t
         WHERE d.event_id = t.id
           AND d.status IN ('pending', 'retrying', 'transform_failed')
           AND (d.locked_at IS NULL OR d.locked_at < NOW() - INTERVAL '5 minutes')
         RETURNING d.event_id`,
        target.params,
      );
      const affectedEvents = new Set(updRes.rows.map((r) => r.event_id)).size;
      return {
        matched_events: matchedEvents,
        affected_events: affectedEvents,
        affected_deliveries: updRes.rowCount ?? 0,
        skipped_in_flight: skippedInFlight,
      };
    });

    return {
      success: true,
      mode,
      ...result,
    };
  });

  // POST /api/events/bulk/retry — Immediately retry selected (or all filter-matching) events
  fastify.post('/bulk/retry', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = bulkRetrySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const target = buildTargetEventsSql(parsed.data, ws.id);
    if (!target) {
      return reply.status(400).send({ error: 'Provide either non-empty ids or all_matching=true.' });
    }

    const result = await withTransaction(async (client) => {
      const matchedRes = await client.query<{ count: number }>(
        `WITH target AS (${target.sql}) SELECT COUNT(*)::int AS count FROM target`,
        target.params,
      );
      const matchedEvents = matchedRes.rows[0]?.count ?? 0;

      // Operator retry bypasses the endpoint initial delay and any backoff.
      const requeueRes = await client.query<{ event_id: string }>(
        `WITH target AS (${target.sql})
         UPDATE deliveries d
         SET status = 'pending',
             next_retry_at = NULL,
             first_eligible_at = NULL,
             locked_by = NULL,
             locked_at = NULL,
             lock_token = NULL,
             completed_at = NULL,
             last_error = NULL
         FROM target t
         WHERE d.event_id = t.id
           AND d.status IN ('pending', 'retrying', 'failed', 'dead')
           AND (d.locked_at IS NULL OR d.locked_at < NOW() - INTERVAL '5 minutes')
         RETURNING d.event_id`,
        target.params,
      );
      const requeuedDeliveries = requeueRes.rowCount ?? 0;

      // 2. For matched events with NO pending/retrying delivery (e.g. succeeded or previously cleared),
      //    recreate deliveries through the router transform so drop/include/exclude still apply.
      //    Operator retry delivers immediately and skips delay, defer, and dedupe.
      const missingRes = await client.query<{
        id: string;
        source_id: string;
        event_type: string | null;
        body: string;
        headers: string | null;
        query: string | null;
        content_type: string | null;
        signature_valid: number | null;
        received_at: string | Date | null;
        source_name: string;
        source_provider: string | null;
      }>(
        `WITH target AS (${target.sql})
         SELECT e.id, e.source_id, e.event_type, e.body, e.headers, e.query, e.content_type,
                e.signature_valid, e.received_at, s.name AS source_name, s.provider AS source_provider
         FROM target t
         JOIN events e ON e.id = t.id
         JOIN sources s ON s.id = e.source_id
         WHERE NOT EXISTS (
           SELECT 1 FROM deliveries d
           WHERE d.event_id = e.id
             AND d.status IN ('pending', 'retrying', 'transform_failed')
         )`,
        target.params,
      );

      let createdDeliveries = 0;
      for (const event of missingRes.rows) {
        const routes = await resolveEventRoutes(client, ws.id, event.source_id, event.event_type ?? null);
        let eventHeaders: Record<string, string> = {};
        try {
          eventHeaders = event.headers ? JSON.parse(event.headers) : {};
        } catch {
          eventHeaders = {};
        }
        const ids = await dispatchEventDeliveries(client, {
          eventId: event.id,
          routes,
          receivedAt: event.received_at,
          immediate: true,
          skipDedupe: true,
          idPrefix: 'del_',
          workspace: { id: ws.id, slug: ws.slug },
          source: {
            id: event.source_id,
            name: event.source_name,
            provider: event.source_provider ?? 'generic',
          },
          eventType: event.event_type ?? null,
          headers: eventHeaders,
          body: event.body,
          query: event.query ?? '',
          signatureValid: event.signature_valid,
          contentType: event.content_type ?? null,
        });
        createdDeliveries += ids.length;
      }

      if (requeuedDeliveries > 0 || createdDeliveries > 0) {
        await client.query("SELECT pg_notify('hookrelay_queue_wake', 'bulk-retry')");
      }

      return {
        matched_events: matchedEvents,
        requeued_deliveries: requeuedDeliveries,
        created_deliveries: createdDeliveries,
        total_queued: requeuedDeliveries + createdDeliveries,
      };
    });

    if (result.total_queued > 0) {
      deliveryEvents.emit('queue:wake');
      await fastify.forceWakeWorker?.().catch(() => {});
    }

    return {
      success: true,
      ...result,
    };
  });

  // POST /api/events/bulk/reprocess-transform-failed
  fastify.post('/bulk/reprocess-transform-failed', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = bulkRetrySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    let eventIds: string[] | undefined;
    if (parsed.data.all_matching) {
      const target = buildTargetEventsSql(parsed.data, ws.id);
      if (!target) {
        return reply.status(400).send({ error: 'Provide either non-empty ids or all_matching=true.' });
      }
      const matched = await db.query<{ id: string }>(target.sql, target.params);
      eventIds = matched.rows.map((row) => row.id);
    } else if (parsed.data.ids?.length) {
      eventIds = parsed.data.ids;
    }

    const result = await reprocessTransformFailed(db, {
      workspaceId: ws.id,
      eventIds,
    });
    if (result.requeued > 0) {
      await db.query("SELECT pg_notify('hookrelay_queue_wake', 'reprocess-transform-failed')");
      deliveryEvents.emit('queue:wake');
      await fastify.forceWakeWorker?.().catch(() => {});
    }
    return { success: true, ...result };
  });

  // GET /api/events/:id
  fastify.get('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };

    const eventRes = await db.query(
      `SELECT e.*, s.name AS source_name, s.provider AS source_provider
       FROM events e
       JOIN sources s ON e.source_id = s.id
       WHERE e.id = $1 AND e.workspace_id = $2`,
      [id, ws.id],
    );
    const event = eventRes.rows[0];
    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    const delRes = await db.query(
      `SELECT d.*, e.url AS endpoint_url, e.name AS endpoint_name, r.name AS router_name
       FROM deliveries d
       JOIN endpoints e ON d.endpoint_id = e.id
       LEFT JOIN routers r ON r.id = d.router_id
       WHERE d.event_id = $1
       ORDER BY d.created_at ASC`,
      [id],
    );

    const deliveryIds = delRes.rows.map((d: any) => d.id);
    const attemptsByDelivery = new Map<string, DeliveryAttempt[]>();
    if (deliveryIds.length > 0) {
      const attRes = await db.query(
        `SELECT id, delivery_id, attempt, status, request_method, request_url,
                request_headers, request_body, response_status, response_headers,
                response_body, error, duration_ms, attempted_at
         FROM delivery_attempts
         WHERE delivery_id = ANY($1::text[])
         ORDER BY attempt ASC, attempted_at ASC`,
        [deliveryIds],
      );
      for (const row of attRes.rows) {
        const item: DeliveryAttempt = {
          id: row.id,
          delivery_id: row.delivery_id,
          attempt: row.attempt,
          status: row.status === 'success' ? 'success' : 'failed',
          request_method: row.request_method,
          request_url: row.request_url,
          request_headers: parseStoredHeaders(row.request_headers),
          request_body: row.request_body ?? null,
          response_status: row.response_status ?? null,
          response_headers: parseStoredHeaders(row.response_headers),
          response_body: row.response_body ?? null,
          error: row.error ?? null,
          duration_ms: row.duration_ms ?? null,
          attempted_at: row.attempted_at instanceof Date ? row.attempted_at.toISOString() : row.attempted_at,
        };
        const list = attemptsByDelivery.get(row.delivery_id);
        if (list) list.push(item);
        else attemptsByDelivery.set(row.delivery_id, [item]);
      }
    }

    const deliveries = delRes.rows.map((d: any) => ({
      ...d,
      next_retry_at: d.next_retry_at instanceof Date ? d.next_retry_at.toISOString() : d.next_retry_at,
      first_eligible_at:
        d.first_eligible_at instanceof Date ? d.first_eligible_at.toISOString() : d.first_eligible_at ?? null,
      created_at: d.created_at instanceof Date ? d.created_at.toISOString() : d.created_at,
      completed_at: d.completed_at instanceof Date ? d.completed_at.toISOString() : d.completed_at,
      locked_at: d.locked_at instanceof Date ? d.locked_at.toISOString() : d.locked_at,
      attempt_history: attemptsByDelivery.get(d.id) ?? [],
    })) as Array<Delivery & { attempt_history: DeliveryAttempt[] }>;

    return {
      ...event,
      received_at: event.received_at instanceof Date ? event.received_at.toISOString() : event.received_at,
      deliveries,
    };
  });

  // POST /api/events/:id/replay
  fastify.post('/:id/replay', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };

    const eventRes = await db.query(
      `SELECT e.id, e.source_id, e.event_type, e.body, e.headers, e.query, e.content_type, e.signature_valid, e.received_at,
              s.name AS source_name, s.provider AS source_provider
       FROM events e
       JOIN sources s ON s.id = e.source_id
       WHERE e.id = $1 AND e.workspace_id = $2`,
      [id, ws.id],
    );
    const event = eventRes.rows[0];
    if (!event) {
      return reply.status(404).send({ error: 'Event not found' });
    }

    const routes = await resolveEventRoutes(db, ws.id, event.source_id, event.event_type ?? null);
    let eventHeaders: Record<string, string> = {};
    try {
      eventHeaders = event.headers ? JSON.parse(event.headers) : {};
    } catch {
      eventHeaders = {};
    }

    // Manual replay delivers immediately. Delay, defer, and dedupe apply only at ingest.
    let newDeliveryIds: string[] = [];
    await withTransaction(async (client) => {
      newDeliveryIds = await dispatchEventDeliveries(client, {
        eventId: id,
        routes,
        receivedAt: event.received_at,
        immediate: true,
        skipDedupe: true,
        idPrefix: 'del_',
        workspace: { id: ws.id, slug: ws.slug },
        source: { id: event.source_id, name: event.source_name, provider: event.source_provider ?? 'generic' },
        eventType: event.event_type ?? null,
        headers: eventHeaders,
        body: event.body,
        query: event.query ?? '',
        signatureValid: event.signature_valid,
        contentType: event.content_type ?? null,
      });
      if (newDeliveryIds.length > 0) {
        await client.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [id]);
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

  // POST /api/events/:id/reprocess-transform-failed
  fastify.post('/:id/reprocess-transform-failed', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const eventRes = await db.query('SELECT id FROM events WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if (!eventRes.rows[0]) {
      return reply.status(404).send({ error: 'Event not found' });
    }
    const result = await reprocessTransformFailed(db, { workspaceId: ws.id, eventIds: [id] });
    if (result.requeued > 0) {
      await db.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [id]);
      deliveryEvents.emit('queue:wake');
      await fastify.forceWakeWorker?.().catch(() => {});
    }
    return { success: true, ...result };
  });

  // DELETE /api/events/:id
  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const result = await db.query(
      'DELETE FROM events WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    if ((result.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Event not found' });
    }
    return { success: true };
  });
};
