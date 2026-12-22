import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { firstEligibleDueSql, retryBackoffDueSql } from '../delivery/delay.js';
import { isRedisConnected } from '../redis.js';
import { systemState, type SystemStateSnapshot } from '../system-state.js';
import { getBuildInfo, type BuildInfo } from '../version.js';

export interface ReadinessCheckResult {
  httpStatus: 200 | 503;
  body: {
    status: 'ok' | 'draining' | 'shutting_down' | 'unhealthy';
    ready: boolean;
    version: string;
    build: BuildInfo;
    uptime: number;
    timestamp: string;
    system: SystemStateSnapshot;
    checks: {
      postgres: {
        ok: boolean;
        latency_ms: number | null;
        error?: string;
      };
      redis: {
        backend: string;
        redis_configured: boolean;
        redis_connected: boolean;
        key_prefix: string;
      };
      spool: {
        ok: boolean;
        pending_files: number;
        rejected_files: number;
        recycle_bin_files: number;
        recycle_bin_non_empty: boolean;
        moved_to_recycle_bin_total: number;
        pending_warn_threshold: number;
        rejected_warn_threshold: number;
        rejected_max_files: number;
        counts_approximate: boolean;
        warning: boolean;
        warning_reasons: string[];
        draining: boolean;
      };
    };
    rate_limiter: {
      backend: string;
      redis_configured: boolean;
      redis_connected: boolean;
      key_prefix: string;
    };
  };
}

export async function evaluateReadiness(fastify: FastifyInstance): Promise<ReadinessCheckResult> {
  const sys = systemState.getState();
  const rl = fastify.rateLimiter?.getStatus() ?? {
    backend: 'redis' as const,
    redis_configured: true,
    redis_connected: isRedisConnected(),
    key_prefix: 'hookrelay:rl',
  };
  const spoolStatus = fastify.webhookSpool?.getStatus();

  let pgOk = false;
  let pgLatencyMs: number | null = null;
  let pgError: string | undefined;

  if (fastify.db) {
    const start = Date.now();
    try {
      await fastify.db.query('SELECT 1');
      pgOk = true;
      pgLatencyMs = Date.now() - start;
    } catch (err) {
      pgOk = false;
      pgLatencyMs = Date.now() - start;
      pgError = err instanceof Error ? err.message : String(err);
    }
  } else {
    pgError = 'Database not initialized';
  }

  const redisOk = Boolean(rl.redis_connected);
  const ready = sys.mode === 'up' && pgOk && redisOk;
  let status: 'ok' | 'draining' | 'shutting_down' | 'unhealthy';
  if (sys.mode === 'shutting_down') {
    status = 'shutting_down';
  } else if (sys.mode === 'draining') {
    status = 'draining';
  } else if (!pgOk || !redisOk) {
    status = 'unhealthy';
  } else {
    status = 'ok';
  }

  return {
    httpStatus: ready ? 200 : 503,
    body: {
      status,
      ready,
      version: '0.2.0',
      build: getBuildInfo(),
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      system: sys,
      checks: {
        postgres: {
          ok: pgOk,
          latency_ms: pgLatencyMs,
          ...(pgError ? { error: pgError } : {}),
        },
        redis: rl,
        spool: {
          ok: true,
          pending_files: spoolStatus?.pending_files ?? 0,
          rejected_files: spoolStatus?.rejected_files ?? 0,
          recycle_bin_files: spoolStatus?.recycle_bin_files ?? 0,
          recycle_bin_non_empty: spoolStatus?.recycle_bin_non_empty ?? false,
          moved_to_recycle_bin_total: spoolStatus?.moved_to_recycle_bin_total ?? 0,
          pending_warn_threshold: spoolStatus?.pending_warn_threshold ?? 1000,
          rejected_warn_threshold: spoolStatus?.rejected_warn_threshold ?? 1000,
          rejected_max_files: spoolStatus?.rejected_max_files ?? 10000,
          counts_approximate: spoolStatus?.counts_approximate ?? false,
          warning: spoolStatus?.warning ?? false,
          warning_reasons: spoolStatus?.warning_reasons ?? [],
          draining: spoolStatus?.draining ?? false,
        },
      },
      rate_limiter: rl,
    },
  };
}

async function buildSystemStatus(fastify: FastifyInstance) {
  const readiness = await evaluateReadiness(fastify);
  let queuedDeliveries = 0;
  let dueDeliveries = 0;

  if (readiness.body.checks.postgres.ok && fastify.db) {
    try {
      const res = await fastify.db.query<{ total_queued: number; due_now: number }>(
        `SELECT
           COUNT(*)::int AS total_queued,
           COUNT(CASE WHEN ${firstEligibleDueSql('d', 'NOW()')} AND ${retryBackoffDueSql('d', 'NOW()')} THEN 1 END)::int AS due_now
         FROM deliveries d
         WHERE d.status IN ('pending', 'retrying')`,
      );
      queuedDeliveries = res.rows[0]?.total_queued ?? 0;
      dueDeliveries = res.rows[0]?.due_now ?? 0;
    } catch {
      // Non-fatal while DB is unhealthy
    }
  }

  return {
    ...readiness.body,
    queue: {
      total_queued: queuedDeliveries,
      due_now: dueDeliveries,
      in_flight: fastify.getInFlightCount?.() ?? 0,
    },
  };
}

export const systemRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/status', async () => {
    return buildSystemStatus(fastify);
  });

  fastify.post('/drain', async (request, reply) => {
    const body = (request.body ?? {}) as { reason?: string };
    const before = systemState.getState();
    if (before.mode === 'shutting_down') {
      return reply.status(409).send({
        error: 'Instance is already shutting down',
        ...(await buildSystemStatus(fastify)),
      });
    }
    systemState.markDraining(body.reason);
    fastify.log.warn(
      { reason: systemState.getState().reason },
      '[hookrelay] System entered draining mode (health checks now return 503)',
    );
    return buildSystemStatus(fastify);
  });

  fastify.post('/resume', async (_request, reply) => {
    const before = systemState.getState();
    if (before.mode === 'shutting_down') {
      return reply.status(409).send({
        error: 'Cannot resume while instance is shutting down',
        ...(await buildSystemStatus(fastify)),
      });
    }
    systemState.markUp();
    fastify.log.info('[hookrelay] System resumed accepting traffic (health checks return 200 when healthy)');
    return buildSystemStatus(fastify);
  });

  fastify.post('/spool/clear-rejected', async () => {
    const res = await fastify.webhookSpool.clearRejected(5000);
    return {
      success: true,
      ...res,
    };
  });

  fastify.post('/spool/empty-recycle-bin', async (request, reply) => {
    const body = (request.body ?? {}) as { confirm?: boolean };
    if (body.confirm !== true) {
      return reply.status(400).send({
        error: 'Permanent deletion requires { "confirm": true } in the request body.',
      });
    }
    const res = await fastify.webhookSpool.emptyRecycleBin(5000);
    return {
      success: true,
      ...res,
    };
  });
};
