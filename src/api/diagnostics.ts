import type { FastifyPluginAsync } from 'fastify';
import { firstEligibleDueSql, nextGateSql, retryBackoffDueSql } from '../delivery/delay.js';
import { getDeliverySettings } from '../delivery/settings.js';
import { deliveryEvents } from '../delivery/worker.js';
import { requireWorkspace } from '../workspaces.js';

export const diagnosticsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const settings = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const circuitCutoff = new Date(nowMs - settings.circuit_cooldown_ms).toISOString();

    const workerDiag = fastify.getWorkerDiagnostics();

    const isSiteAdmin = Boolean(request.authUser?.is_site_admin_org);
    // Live worker pods (embedded + standalone containers) — visible only to Site Admin.
    const podsRes = isSiteAdmin
      ? await db
          .query(
            `SELECT worker_id, hostname, pid, concurrency, in_flight_count,
                    total_dispatched::text, total_completed::text, total_errors::text,
                    last_error, started_at, last_seen_at
             FROM worker_heartbeats
             WHERE last_seen_at > NOW() - INTERVAL '30 seconds'
             ORDER BY last_seen_at DESC`,
          )
          .catch(() => ({ rows: [] as any[] }))
      : { rows: [] as any[] };

    const workerPods = podsRes.rows.map((p: any) => ({
      worker_id: p.worker_id,
      hostname: p.hostname,
      pid: p.pid,
      concurrency: p.concurrency,
      in_flight_count: p.in_flight_count,
      total_dispatched: Number(p.total_dispatched),
      total_completed: Number(p.total_completed),
      total_errors: Number(p.total_errors),
      last_error: p.last_error ?? null,
      started_at: p.started_at instanceof Date ? p.started_at.toISOString() : p.started_at,
      last_seen_at: p.last_seen_at instanceof Date ? p.last_seen_at.toISOString() : p.last_seen_at,
    }));

    const effectiveWorkerDiag =
      !workerDiag.running && workerPods.length > 0
        ? {
            ...workerDiag,
            running: true,
            mode: 'external_pods',
            concurrency: workerPods.reduce((acc, p) => acc + p.concurrency, 0),
            in_flight_count: workerPods.reduce((acc, p) => acc + p.in_flight_count, 0),
            available_slots: workerPods.reduce(
              (acc, p) => acc + Math.max(0, p.concurrency - p.in_flight_count),
              0,
            ),
            total_dispatched: workerPods.reduce((acc, p) => acc + p.total_dispatched, 0),
            total_completed: workerPods.reduce((acc, p) => acc + p.total_completed, 0),
            total_errors: workerPods.reduce((acc, p) => acc + p.total_errors, 0),
            last_tick_at: workerPods[0]?.last_seen_at ?? null,
            last_error: workerPods.find((p) => p.last_error)?.last_error ?? null,
          }
        : {
            ...workerDiag,
            mode: workerDiag.running ? 'embedded' : 'stopped',
          };

    const [summaryRes, endpointsRes] = await Promise.all([
      db.query(
        `SELECT
           COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END)::int AS total_queued,
           COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead,
           COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND e.id IS NULL THEN 1 END)::int AS orphaned_endpoint,
           COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 0 THEN 1 END)::int AS blocked_endpoint_inactive,
           COUNT(CASE
             WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
               AND e.circuit_state = 'open' AND e.circuit_last_failure_at IS NOT NULL AND e.circuit_last_failure_at > $1::timestamptz THEN 1
           END)::int AS blocked_circuit_open,
           COUNT(CASE
             WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
               AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= $1::timestamptz)
               AND NOT (${firstEligibleDueSql('d', '$2::timestamptz')} AND ${retryBackoffDueSql('d', '$2::timestamptz')}) THEN 1
           END)::int AS deferred_future,
           COUNT(CASE
             WHEN d.status IN ('pending', 'retrying') AND e.id IS NOT NULL AND e.active = 1
               AND (e.circuit_state != 'open' OR e.circuit_last_failure_at IS NULL OR e.circuit_last_failure_at <= $1::timestamptz)
               AND ${firstEligibleDueSql('d', '$2::timestamptz')}
               AND ${retryBackoffDueSql('d', '$2::timestamptz')} THEN 1
           END)::int AS due_now,
           MIN(${nextGateSql('d', '$2::timestamptz')}) AS earliest_next_retry_at
         FROM deliveries d
         LEFT JOIN endpoints e ON d.endpoint_id = e.id
         LEFT JOIN events ev ON d.event_id = ev.id
         WHERE COALESCE(ev.workspace_id, e.workspace_id) = $3`,
        [circuitCutoff, nowIso, ws.id],
      ),
      db.query(
        `SELECT
           e.id, e.url, e.name, e.notes, e.active, e.circuit_state, e.circuit_failure_count,
           e.circuit_last_failure_at, e.rate_limit_count, e.rate_limit_window_sec,
           e.max_in_flight, e.initial_delay_ms, e.drain_policy, e.batch_size, e.batch_window_ms,
           COUNT(CASE WHEN d.status = 'pending' THEN 1 END)::int AS pending_count,
           COUNT(CASE WHEN d.status = 'retrying' THEN 1 END)::int AS retrying_count,
           COUNT(CASE WHEN d.status = 'dead' THEN 1 END)::int AS dead_count,
           COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND ${firstEligibleDueSql('d', '$1::timestamptz')} AND ${retryBackoffDueSql('d', '$1::timestamptz')} THEN 1 END)::int AS due_now_count,
           COUNT(CASE WHEN d.status IN ('pending', 'retrying') AND NOT (${firstEligibleDueSql('d', '$1::timestamptz')} AND ${retryBackoffDueSql('d', '$1::timestamptz')}) THEN 1 END)::int AS deferred_count,
           MIN(${nextGateSql('d', '$1::timestamptz')}) AS next_eligible_at,
           (SELECT d2.last_error FROM deliveries d2 WHERE d2.endpoint_id = e.id AND d2.last_error IS NOT NULL ORDER BY COALESCE(d2.completed_at, d2.created_at) DESC LIMIT 1) AS last_error
         FROM endpoints e
         LEFT JOIN deliveries d ON d.endpoint_id = e.id
         WHERE e.workspace_id = $2
         GROUP BY e.id
         ORDER BY (COUNT(CASE WHEN d.status IN ('pending', 'retrying') THEN 1 END)) DESC,
                  COUNT(CASE WHEN d.status = 'dead' THEN 1 END) DESC,
                  e.url ASC`,
        [nowIso, ws.id],
      ),
    ]);

    const summary = summaryRes.rows[0];
    if (summary.earliest_next_retry_at instanceof Date) {
      summary.earliest_next_retry_at = summary.earliest_next_retry_at.toISOString();
    }

    const waitingBatchMap = new Map<string, any>(
      (workerDiag.waiting_batches ?? []).map((b: any) => [b.endpoint_id, b]),
    );
    const inFlightByEp = new Map<string, number>();
    const inFlightReqsByEp = new Map<string, number>();
    for (const item of workerDiag.in_flight ?? []) {
      inFlightByEp.set(item.endpoint_id, (inFlightByEp.get(item.endpoint_id) ?? 0) + item.batch_size);
      inFlightReqsByEp.set(item.endpoint_id, (inFlightReqsByEp.get(item.endpoint_id) ?? 0) + 1);
    }

    const endpoints = endpointsRes.rows.map((ep: any) => {
      const queued = ep.pending_count + ep.retrying_count;
      let cooldownRemainingMs = 0;
      if (ep.circuit_state === 'open' && ep.circuit_last_failure_at) {
        const lastFailMs =
          ep.circuit_last_failure_at instanceof Date
            ? ep.circuit_last_failure_at.getTime()
            : Date.parse(ep.circuit_last_failure_at);
        if (!Number.isNaN(lastFailMs)) {
          cooldownRemainingMs = Math.max(0, lastFailMs + settings.circuit_cooldown_ms - nowMs);
        }
      }

      const inFlight = inFlightByEp.get(ep.id) ?? 0;
      const inFlightRequests = inFlightReqsByEp.get(ep.id) ?? 0;
      const effectiveMaxInFlight =
        ep.max_in_flight && ep.max_in_flight > 0
          ? Math.min(ep.max_in_flight, settings.concurrency)
          : settings.default_max_in_flight > 0
            ? Math.min(settings.default_max_in_flight, settings.concurrency)
            : settings.concurrency;
      const waitingBatch = waitingBatchMap.get(ep.id) ?? null;

      let blocker: string = 'idle';
      if (queued > 0) {
        if (Number(ep.active) !== 1) blocker = 'inactive';
        else if (ep.circuit_state === 'open' && cooldownRemainingMs > 0) blocker = 'circuit_open';
        else if (inFlightRequests >= effectiveMaxInFlight) blocker = 'max_in_flight';
        else if (inFlight > 0) blocker = 'in_flight';
        else if (waitingBatch) blocker = 'batch_waiting';
        else if (ep.due_now_count > 0) blocker = 'due_ready';
        else if (ep.deferred_count > 0) blocker = 'deferred';
      }

      return {
        id: ep.id,
        url: ep.url,
        name: ep.name ?? null,
        notes: ep.notes ?? null,
        active: Number(ep.active) === 1,
        circuit_state: ep.circuit_state,
        circuit_failure_count: ep.circuit_failure_count,
        circuit_cooldown_remaining_ms: cooldownRemainingMs,
        rate_limit_count: ep.rate_limit_count ?? null,
        rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
        max_in_flight: ep.max_in_flight ?? null,
        initial_delay_ms: Number(ep.initial_delay_ms),
        drain_policy: ep.drain_policy,
        effective_max_in_flight: effectiveMaxInFlight,
        batch_size: ep.batch_size ?? null,
        batch_window_ms: ep.batch_window_ms ?? null,
        pending_count: ep.pending_count,
        retrying_count: ep.retrying_count,
        dead_count: ep.dead_count,
        due_now_count: ep.due_now_count,
        deferred_count: ep.deferred_count,
        in_flight_count: inFlight,
        in_flight_requests: inFlightRequests,
        waiting_batch: waitingBatch,
        next_eligible_at:
          ep.next_eligible_at instanceof Date ? ep.next_eligible_at.toISOString() : ep.next_eligible_at ?? null,
        last_error: ep.last_error ?? null,
        blocker,
      };
    });

    return {
      timestamp: nowIso,
      workspace: ws.slug,
      worker: effectiveWorkerDiag,
      worker_pods: workerPods,
      spool: fastify.webhookSpool?.getStatus() ?? null,
      queue_summary: summary,
      rate_limiter: fastify.rateLimiter?.getStatus() ?? null,
      endpoints,
    };
  });

  fastify.post('/wake', async () => {
    const result = await fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    await db.query("SELECT pg_notify('hookrelay_queue_wake', 'manual')").catch(() => {});
    return { success: true, ...result };
  });

  fastify.post('/endpoints/:id/reset-circuit', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await db.query(
      `UPDATE endpoints
       SET circuit_state = 'closed',
           circuit_failure_count = 0,
           circuit_last_failure_at = NULL
       WHERE id = $1
       RETURNING id`,
      [id],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }

    const result = await fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    await db.query("SELECT pg_notify('hookrelay_queue_wake', 'reset-circuit')").catch(() => {});
    return { success: true, ...result };
  });

  fastify.post('/release-deferred', async (request) => {
    const body = (request.body ?? {}) as { include_retrying?: boolean };
    const info = body.include_retrying
      ? await db.query(
          `UPDATE deliveries
           SET next_retry_at = NULL, first_eligible_at = NULL
           WHERE status IN ('pending', 'retrying')
             AND (next_retry_at IS NOT NULL OR first_eligible_at IS NOT NULL)`,
        )
      : await db.query(
          `UPDATE deliveries
           SET next_retry_at = NULL, first_eligible_at = NULL
           WHERE status = 'pending'
             AND (next_retry_at IS NOT NULL OR first_eligible_at IS NOT NULL)`,
        );

    const result = await fastify.forceWakeWorker();
    deliveryEvents.emit('queue:wake');
    await db.query("SELECT pg_notify('hookrelay_queue_wake', 'release-deferred')").catch(() => {});
    return { success: true, released: info.rowCount ?? 0, ...result };
  });
};
