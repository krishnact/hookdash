import type { FastifyPluginAsync } from 'fastify';
import { getDeliverySettings } from '../delivery/settings.js';
import { deliveryEvents } from '../delivery/worker.js';

export const diagnosticsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/diagnostics
  fastify.get('/', async () => {
    const settings = getDeliverySettings(db, fastify.hookdashConfig?.delivery);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const circuitCutoff = new Date(nowMs - settings.circuit_cooldown_ms).toISOString();

    const workerDiag = fastify.getWorkerDiagnostics();

    // Queue breakdown explaining WHY every queued row isn't sent yet
    const summary = db.prepare(`
      SELECT
        COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END) AS total_queued,
        COUNT(CASE WHEN d.status = 'dead' THEN 1 END) AS dead,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NULL THEN 1
        END) AS orphaned_endpoint,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 0 THEN 1
        END) AS blocked_endpoint_inactive,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND e.circuit_state = 'open' AND e.circuit_last_failure_at IS NOT NULL AND e.circuit_last_failure_at > ? THEN 1
        END) AS blocked_circuit_open,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= ?)
            AND d.next_retry_at IS NOT NULL AND d.next_retry_at > ? THEN 1
        END) AS deferred_future,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
            AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= ?)
            AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?) THEN 1
        END) AS due_now,
        MIN(CASE
          WHEN d.status IN ('pending', 'retrying') AND d.next_retry_at IS NOT NULL AND d.next_retry_at > ? THEN d.next_retry_at
        END) AS earliest_next_retry_at
      FROM deliveries d
      LEFT JOIN endpoints e ON d.endpoint_id = e.id
    `).get(circuitCutoff, circuitCutoff, nowIso, circuitCutoff, nowIso, nowIso) as Record<string, any>;

    // Per-endpoint diagnostic breakdown
    const endpointRows = db.prepare(`
      SELECT
        e.id,
        e.url,
        e.active,
        e.circuit_state,
        e.circuit_failure_count,
        e.circuit_last_failure_at,
        e.rate_limit_count,
        e.rate_limit_window_sec,
        e.batch_size,
        e.batch_window_ms,
        COUNT(CASE WHEN d.status = 'pending' THEN 1 END) AS pending_count,
        COUNT(CASE WHEN d.status = 'retrying' THEN 1 END) AS retrying_count,
        COUNT(CASE WHEN d.status = 'dead' THEN 1 END) AS dead_count,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?) THEN 1
        END) AS due_now_count,
        COUNT(CASE
          WHEN d.status IN ('pending', 'retrying') AND d.next_retry_at IS NOT NULL AND d.next_retry_at > ? THEN 1
        END) AS deferred_count,
        MIN(CASE
          WHEN d.status IN ('pending', 'retrying') AND d.next_retry_at IS NOT NULL AND d.next_retry_at > ? THEN d.next_retry_at
        END) AS next_retry_at,
        (SELECT d2.last_error FROM deliveries d2 WHERE d2.endpoint_id = e.id AND d2.last_error IS NOT NULL ORDER BY COALESCE(d2.completed_at, d2.created_at) DESC LIMIT 1) AS last_error
      FROM endpoints e
      LEFT JOIN deliveries d ON d.endpoint_id = e.id
      GROUP BY e.id
      ORDER BY (pending_count + retrying_count) DESC, dead_count DESC, e.url ASC
    `).all(nowIso, nowIso, nowIso) as any[];

    const waitingBatchMap = new Map<string, any>(
      (workerDiag.waiting_batches ?? []).map((b: any) => [b.endpoint_id, b]),
    );
    const inFlightByEp = new Map<string, number>();
    for (const item of workerDiag.in_flight ?? []) {
      inFlightByEp.set(item.endpoint_id, (inFlightByEp.get(item.endpoint_id) ?? 0) + item.batch_size);
    }

    const endpoints = endpointRows.map((ep) => {
      const queued = ep.pending_count + ep.retrying_count;
      let cooldownRemainingMs = 0;
      if (ep.circuit_state === 'open' && ep.circuit_last_failure_at) {
        const lastFailMs = Date.parse(ep.circuit_last_failure_at);
        if (!Number.isNaN(lastFailMs)) {
          cooldownRemainingMs = Math.max(0, lastFailMs + settings.circuit_cooldown_ms - nowMs);
        }
      }

      const inFlight = inFlightByEp.get(ep.id) ?? 0;
      const waitingBatch = waitingBatchMap.get(ep.id) ?? null;

      let blocker: string = 'idle';
      if (queued > 0) {
        if (!ep.active) {
          blocker = 'inactive';
        } else if (ep.circuit_state === 'open' && cooldownRemainingMs > 0) {
          blocker = 'circuit_open';
        } else if (inFlight > 0) {
          blocker = 'in_flight';
        } else if (waitingBatch) {
          blocker = 'batch_waiting';
        } else if (ep.due_now_count > 0) {
          blocker = 'due_ready';
        } else if (ep.deferred_count > 0) {
          blocker = 'deferred';
        }
      }

      return {
        id: ep.id,
        url: ep.url,
        active: ep.active === 1,
        circuit_state: ep.circuit_state,
        circuit_failure_count: ep.circuit_failure_count,
        circuit_cooldown_remaining_ms: cooldownRemainingMs,
        rate_limit_count: ep.rate_limit_count ?? null,
        rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
        batch_size: ep.batch_size ?? null,
        batch_window_ms: ep.batch_window_ms ?? null,
        pending_count: ep.pending_count,
        retrying_count: ep.retrying_count,
        dead_count: ep.dead_count,
        due_now_count: ep.due_now_count,
        deferred_count: ep.deferred_count,
        in_flight_count: inFlight,
        waiting_batch: waitingBatch,
        next_retry_at: ep.next_retry_at ?? null,
        last_error: ep.last_error ?? null,
        blocker,
      };
    });

    return {
      timestamp: nowIso,
      worker: workerDiag,
      queue_summary: summary,
      rate_limiter: fastify.rateLimiter?.getStatus() ?? null,
      endpoints,
    };
  });

  // POST /api/diagnostics/wake — force immediate worker dispatch
  fastify.post('/wake', async () => {
    const result = fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    return { success: true, ...result };
  });

  // POST /api/diagnostics/endpoints/:id/reset-circuit — close open circuit breaker
  fastify.post('/endpoints/:id/reset-circuit', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = db.prepare('SELECT id FROM endpoints WHERE id = ?').get(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }

    db.prepare(`
      UPDATE endpoints
      SET circuit_state = 'closed',
          circuit_failure_count = 0,
          circuit_last_failure_at = NULL
      WHERE id = ?
    `).run(id);

    const result = fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    return { success: true, ...result };
  });

  // POST /api/diagnostics/release-deferred — clear future next_retry_at timers
  fastify.post('/release-deferred', async (request) => {
    const body = (request.body ?? {}) as { include_retrying?: boolean };
    const statuses = body.include_retrying ? "('pending', 'retrying')" : "('pending')";
    const info = db.prepare(`
      UPDATE deliveries
      SET next_retry_at = NULL
      WHERE status IN ${statuses}
        AND next_retry_at IS NOT NULL
    `).run();

    const result = fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    return { success: true, released: info.changes, ...result };
  });
};
