import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { nanoid } from 'nanoid';
import { Client, type Pool } from 'pg';
import type { HookRelayConfig, Delivery, DeliveryConfig } from '../types/index.js';
import { getPool, resolveDatabaseUrl, withTransaction } from '../db/connection.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { getNextRetryDelay, shouldRetry } from './retry.js';
import { getDeliverySettings, settingsEvents } from './settings.js';
import { EndpointRateLimiter } from './rate-limiter.js';
import { applyTransform, resolveDynamicEndpointUrl } from './transform.js';
import { parseTransformFailurePolicy } from './transform-failure.js';
import { deliveryExcludedByDecisions } from './router-dispatch.js';
import { buildDeliveryContext, renderHeadersTemplate } from './templates.js';
import { appendRawQueryToUrl } from './query-params.js';
import { deliverHttp } from './http-client.js';
import { recordDeliveryAttempt } from './attempt-log.js';
import {
  drainKafkaReplyOutbox,
  enqueueKafkaReply,
  startKafkaReplyPublisher,
  stopKafkaReplyPublisher,
} from './kafka-reply.js';
import {
  applyKafkaReplySettings,
  initKafkaReplySettings,
  KAFKA_REPLY_NOTIFY_CHANNEL,
} from './kafka-reply-settings.js';
import { metrics } from '../metrics.js';
import { firstEligibleDueSql } from './delay.js';

export const deliveryEvents = new EventEmitter();

const STALE_LOCK_MS = 5 * 60 * 1000; // Reclaim locks older than 5 minutes after a crashed worker

function transformPolicyForStage(delivery: any, stage: string): 'passthrough' | 'park' {
  return parseTransformFailurePolicy(
    stage === 'router' ? delivery.router_transform_failure_policy : delivery.endpoint_transform_failure_policy,
  );
}

function toMs(ts: Date | string | null | undefined): number {
  if (!ts) return Date.now();
  if (ts instanceof Date) return ts.getTime();
  const normalized = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

export class DeliveryWorker {
  readonly workerId: string;
  private db: Pool;
  private dbUrl: string;
  private configDefaults: DeliveryConfig;
  private cachedSettings: DeliveryConfig | null = null;
  private intervalId: NodeJS.Timeout | null = null;
  private heartbeatIntervalId: NodeJS.Timeout | null = null;
  private listenClient: Client | null = null;
  private immediateScheduled = false;
  private immediateId: NodeJS.Immediate | null = null;
  private batchFlushTimerId: NodeJS.Timeout | null = null;
  private batchFlushAtMs = Infinity;
  private isStarted = false;
  private pollInterval: number;
  private circuitBreaker: CircuitBreaker;
  private rateLimiter: EndpointRateLimiter;
  private ownsRateLimiter: boolean;
  private inFlightIds = new Set<string>();
  private ownedClaimTokens = new Map<string, string>();
  private inFlightByEndpoint = new Map<string, number>();
  private endpointCapOverrides = new Map<string, number | null>();
  private inFlightDetails = new Map<
    string,
    {
      id: string;
      endpoint_id: string;
      endpoint_url: string;
      started_at: string;
      is_batch: boolean;
      batch_size: number;
    }
  >();
  private waitingBatches = new Map<
    string,
    {
      endpoint_id: string;
      endpoint_url: string;
      queued: number;
      batch_size: number;
      flush_at: string;
    }
  >();
  private inFlightPromises = new Set<Promise<void>>();
  private isScheduling = false;

  // Live diagnostics telemetry
  private startedAt: string | null = null;
  private lastTickAt: string | null = null;
  private lastDispatchAt: string | null = null;
  private lastDispatchCount = 0;
  private lastCompletedAt: string | null = null;
  private lastError: string | null = null;
  private lastErrorAt: string | null = null;
  private totalDispatched = 0;
  private totalCompleted = 0;
  private totalErrors = 0;

  private readonly onQueueWake = (): void => {
    this.wake();
  };

  private readonly onSettingsUpdated = (next: DeliveryConfig): void => {
    this.applySettings(next);
    this.wake();
  };

  constructor(config: HookRelayConfig, rateLimiter?: EndpointRateLimiter, workerId?: string) {
    this.db = getPool();
    this.dbUrl = resolveDatabaseUrl(config);
    this.workerId = workerId || `${hostname()}-${process.pid}-${nanoid(6)}`;
    this.configDefaults = config.delivery;
    this.pollInterval = config.delivery.poll_interval;
    this.circuitBreaker = new CircuitBreaker(this.db, {
      failureThreshold: config.delivery.circuit_failure_threshold,
      cooldownMs: config.delivery.circuit_cooldown_ms,
    });
    if (rateLimiter) {
      this.rateLimiter = rateLimiter;
      this.ownsRateLimiter = false;
    } else {
      this.rateLimiter = new EndpointRateLimiter(config.redis);
      this.ownsRateLimiter = true;
    }
  }

  get inFlightCount(): number {
    return this.inFlightIds.size;
  }

  private getEffectiveSettingsSync(): DeliveryConfig {
    return this.cachedSettings ?? this.configDefaults;
  }

  getDiagnostics() {
    const now = Date.now();
    const s = this.getEffectiveSettingsSync();
    return {
      worker_id: this.workerId,
      running: this.isStarted,
      started_at: this.startedAt,
      poll_interval_ms: this.pollInterval,
      concurrency: s.concurrency,
      default_max_in_flight: s.default_max_in_flight,
      in_flight_count: this.inFlightIds.size,
      available_slots: Math.max(0, s.concurrency - this.inFlightIds.size),
      in_flight_by_endpoint: Object.fromEntries(this.inFlightByEndpoint.entries()),
      last_tick_at: this.lastTickAt,
      last_dispatch_at: this.lastDispatchAt,
      last_dispatch_count: this.lastDispatchCount,
      last_completed_at: this.lastCompletedAt,
      last_error: this.lastError,
      last_error_at: this.lastErrorAt,
      total_dispatched: this.totalDispatched,
      total_completed: this.totalCompleted,
      total_errors: this.totalErrors,
      in_flight: [...this.inFlightDetails.values()].map((item) => ({
        ...item,
        elapsed_ms: Math.max(0, now - Date.parse(item.started_at)),
      })),
      waiting_batches: [...this.waitingBatches.values()].map((b) => ({
        ...b,
        flush_in_ms: Math.max(0, Date.parse(b.flush_at) - now),
      })),
    };
  }

  async forceWake(): Promise<{ dispatched: number; in_flight_count: number }> {
    this.lastTickAt = new Date().toISOString();
    const settings = await getDeliverySettings(this.db, this.configDefaults);
    this.applySettings(settings);
    const dispatched = await this.dispatchQueue(settings);
    return { dispatched, in_flight_count: this.inFlightIds.size };
  }

  private recordError(err: unknown): void {
    this.totalErrors++;
    this.lastError = err instanceof Error ? err.message : String(err);
    this.lastErrorAt = new Date().toISOString();
  }

  private applySettings(settings: DeliveryConfig): void {
    this.cachedSettings = settings;
    this.circuitBreaker.configure({
      failureThreshold: settings.circuit_failure_threshold,
      cooldownMs: settings.circuit_cooldown_ms,
    });
    if (this.isStarted && settings.poll_interval !== this.pollInterval) {
      this.schedulePoll(settings.poll_interval);
      console.log(`[hookrelay-worker] Updated poll interval to ${settings.poll_interval}ms`);
    }
  }

  private scheduleBatchFlush(delayMs: number): void {
    if (!this.isStarted) return;
    const clamped = Math.max(10, Math.ceil(delayMs));
    const targetAt = Date.now() + clamped;
    if (this.batchFlushTimerId && this.batchFlushAtMs <= targetAt) return;
    if (this.batchFlushTimerId) clearTimeout(this.batchFlushTimerId);
    this.batchFlushAtMs = targetAt;
    this.batchFlushTimerId = setTimeout(() => {
      this.batchFlushTimerId = null;
      this.batchFlushAtMs = Infinity;
      this.wake();
    }, clamped);
    this.batchFlushTimerId.unref?.();
  }

  wake(): void {
    if (!this.isStarted || this.immediateScheduled) return;
    const s = this.getEffectiveSettingsSync();
    if (this.inFlightIds.size >= s.concurrency) return;

    this.immediateScheduled = true;
    this.immediateId = setImmediate(() => {
      this.immediateScheduled = false;
      this.immediateId = null;
      if (!this.isStarted || this.isScheduling) return;
      this.isScheduling = true;
      this.lastTickAt = new Date().toISOString();
      void this.dispatchQueue(this.getEffectiveSettingsSync())
        .catch((err) => {
          this.recordError(err);
          console.error('[hookrelay-worker] Error processing queue:', err);
        })
        .finally(() => {
          this.isScheduling = false;
        });
    });
  }

  private async startPgListener(): Promise<void> {
    if (!this.isStarted) return;
    try {
      const client = new Client({ connectionString: this.dbUrl });
      client.on('notification', (msg) => {
        if (msg.channel === 'hookrelay_queue_wake') {
          this.wake();
        } else if (msg.channel === 'hookrelay_settings_updated') {
          void getDeliverySettings(this.db, this.configDefaults)
            .then((next) => {
              this.applySettings(next);
              this.wake();
            })
            .catch(() => {});
        } else if (msg.channel === KAFKA_REPLY_NOTIFY_CHANNEL) {
          void applyKafkaReplySettings(this.db).catch(() => {});
        }
      });
      client.on('error', (err) => {
        console.warn(`[hookrelay-worker:${this.workerId}] PG listener error: ${err.message}`);
      });
      await client.connect();
      await client.query('LISTEN hookrelay_queue_wake');
      await client.query('LISTEN hookrelay_settings_updated');
      await client.query(`LISTEN ${KAFKA_REPLY_NOTIFY_CHANNEL}`);
      this.listenClient = client;
    } catch (err) {
      console.warn(`[hookrelay-worker:${this.workerId}] Could not establish LISTEN/NOTIFY; falling back to polling: ${(err as Error).message}`);
    }
  }

  async start(): Promise<void> {
    if (this.isStarted) return;
    this.isStarted = true;
    this.startedAt = new Date().toISOString();

    deliveryEvents.on('queue:wake', this.onQueueWake);
    settingsEvents.on('settings:updated', this.onSettingsUpdated);

    const initial = await getDeliverySettings(this.db, this.configDefaults);
    this.applySettings(initial);
    await initKafkaReplySettings(this.db);
    await startKafkaReplyPublisher();
    this.schedulePoll(initial.poll_interval);
    await this.startPgListener();
    await this.reportHeartbeat();
    this.heartbeatIntervalId = setInterval(() => {
      void this.reportHeartbeat();
    }, 10_000);
    this.heartbeatIntervalId.unref?.();
    this.wake();

    console.log(
      `[hookrelay-worker:${this.workerId}] Started PostgreSQL worker (poll fallback: ${this.pollInterval}ms, concurrency: ${initial.concurrency})`,
    );
  }

  private schedulePoll(intervalMs: number): void {
    if (this.intervalId) clearInterval(this.intervalId);
    this.pollInterval = intervalMs;
    this.intervalId = setInterval(() => {
      if (this.isScheduling) return;
      this.isScheduling = true;
      this.lastTickAt = new Date().toISOString();
      void (async () => {
        const settings = await getDeliverySettings(this.db, this.configDefaults);
        this.applySettings(settings);
        await applyKafkaReplySettings(this.db);
        await drainKafkaReplyOutbox(this.db, this.workerId);
        await this.dispatchQueue(settings);
      })()
        .catch((err) => {
          this.recordError(err);
          console.error('[hookrelay-worker] Error processing queue:', err);
        })
        .finally(() => {
          this.isScheduling = false;
        });
    }, intervalMs);
  }

  private async reportHeartbeat(): Promise<void> {
    const s = this.getEffectiveSettingsSync();
    try {
      await this.db.query(
        `INSERT INTO worker_heartbeats (
           worker_id, hostname, pid, concurrency, in_flight_count,
           total_dispatched, total_completed, total_errors, last_error, started_at, last_seen_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, NOW()), NOW())
         ON CONFLICT (worker_id) DO UPDATE SET
           concurrency = EXCLUDED.concurrency,
           in_flight_count = EXCLUDED.in_flight_count,
           total_dispatched = EXCLUDED.total_dispatched,
           total_completed = EXCLUDED.total_completed,
           total_errors = EXCLUDED.total_errors,
           last_error = EXCLUDED.last_error,
           last_seen_at = NOW()`,
        [
          this.workerId,
          hostname(),
          process.pid,
          s.concurrency,
          this.inFlightIds.size,
          this.totalDispatched,
          this.totalCompleted,
          this.totalErrors,
          this.lastError,
          this.startedAt,
        ],
      );
    } catch {
      // Non-fatal heartbeat failure
    }
  }

  async drain(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  /**
   * Stop scheduling new queue picks (timers, events, LISTEN/NOTIFY) while keeping
   * in-flight deliveries, database, rate limiter, and heartbeat alive for draining.
   */
  async stopScheduling(): Promise<void> {
    this.isStarted = false;
    deliveryEvents.off('queue:wake', this.onQueueWake);
    settingsEvents.off('settings:updated', this.onSettingsUpdated);

    if (this.immediateId) {
      clearImmediate(this.immediateId);
      this.immediateId = null;
      this.immediateScheduled = false;
    }
    if (this.batchFlushTimerId) {
      clearTimeout(this.batchFlushTimerId);
      this.batchFlushTimerId = null;
      this.batchFlushAtMs = Infinity;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.listenClient) {
      const c = this.listenClient;
      this.listenClient = null;
      await c.end().catch(() => {});
    }
  }

  /**
   * Wait for currently in-flight deliveries to finish, bounded by timeoutMs.
   */
  async drainWithTimeout(timeoutMs: number): Promise<{
    drained: boolean;
    remaining_in_flight: number;
    timed_out: boolean;
  }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.inFlightPromises.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          drained: false,
          remaining_in_flight: this.inFlightIds.size,
          timed_out: true,
        };
      }
      const batchDone = Promise.allSettled([...this.inFlightPromises]);
      let timer: NodeJS.Timeout | null = null;
      const timedOut = await Promise.race([
        batchDone.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut && this.inFlightPromises.size > 0) {
        return {
          drained: false,
          remaining_in_flight: this.inFlightIds.size,
          timed_out: true,
        };
      }
    }
    return { drained: true, remaining_in_flight: 0, timed_out: false };
  }

  /**
   * For embedded-worker shutdown: actively dispatch and wait until both in-flight
   * requests AND immediately due queued rows (on active, closed/half-open endpoints)
   * have drained, or timeoutMs expires.
   */
  async drainQueueUntilEmpty(timeoutMs: number): Promise<{
    drained: boolean;
    remaining_in_flight: number;
    remaining_due: number;
    timed_out: boolean;
  }> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const settings = await getDeliverySettings(this.db, this.configDefaults).catch(
      () => this.getEffectiveSettingsSync(),
    );
    this.applySettings(settings);

    const countDueRows = async (): Promise<number> => {
      const circuitCutoff = new Date(Date.now() - settings.circuit_cooldown_ms).toISOString();
      try {
        const res = await this.db.query<{ due: number }>(
          `SELECT COUNT(*)::int AS due
           FROM deliveries d
           JOIN endpoints e ON d.endpoint_id = e.id
           WHERE e.active = 1
             AND ${firstEligibleDueSql('d', 'NOW()')}
             AND (
               (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= NOW()))
               OR (d.status = 'retrying' AND d.next_retry_at <= NOW())
             )
             AND (
               e.circuit_state != 'open'
               OR e.circuit_last_failure_at IS NULL
               OR e.circuit_last_failure_at <= $1::timestamptz
             )`,
          [circuitCutoff],
        );
        return res.rows[0]?.due ?? 0;
      } catch {
        return 0;
      }
    };

    while (true) {
      await this.dispatchQueue(settings).catch(() => 0);
      const due = await countDueRows();

      if (this.inFlightPromises.size === 0 && due === 0) {
        return { drained: true, remaining_in_flight: 0, remaining_due: 0, timed_out: false };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          drained: false,
          remaining_in_flight: this.inFlightIds.size,
          remaining_due: due,
          timed_out: true,
        };
      }

      const waitMs = Math.min(250, remaining);
      if (this.inFlightPromises.size > 0) {
        let timer: NodeJS.Timeout | null = null;
        await Promise.race([
          Promise.allSettled([...this.inFlightPromises]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  /**
   * Release any database row locks still owned by this worker's exact claim tokens
   * so sibling pods can immediately reclaim them without touching locks reclaimed by
   * another instance sharing the same worker_id.
   */
  async releaseOwnedLocks(): Promise<number> {
    if (this.ownedClaimTokens.size === 0) return 0;
    const entries = [...this.ownedClaimTokens.entries()];
    let released = 0;
    try {
      for (const [id, token] of entries) {
        const res = await this.db.query(
          `UPDATE deliveries
           SET locked_by = NULL, locked_at = NULL, lock_token = NULL
           WHERE id = $1 AND lock_token = $2 AND status IN ('pending', 'retrying')`,
          [id, token],
        );
        released += res.rowCount ?? 0;
        this.ownedClaimTokens.delete(id);
      }
      return released;
    } catch {
      return released;
    }
  }

  async stop(): Promise<void> {
    const hadInterval = this.intervalId !== null;
    await this.stopScheduling();
    if (this.heartbeatIntervalId) {
      clearInterval(this.heartbeatIntervalId);
      this.heartbeatIntervalId = null;
    }
    await this.db
      .query('DELETE FROM worker_heartbeats WHERE worker_id = $1', [this.workerId])
      .catch(() => {});
    if (hadInterval) {
      console.log(`[hookrelay-worker:${this.workerId}] Stopped queue worker`);
    }
    if (this.ownsRateLimiter) {
      await this.rateLimiter.close();
    }
    await drainKafkaReplyOutbox(this.db, this.workerId).catch(() => {});
    await stopKafkaReplyPublisher();
  }

  private getEndpointInFlightCap(
    endpointMaxInFlight: number | null | undefined,
    settings: DeliveryConfig,
  ): number {
    if (typeof endpointMaxInFlight === 'number' && endpointMaxInFlight > 0) {
      return Math.min(endpointMaxInFlight, settings.concurrency);
    }
    if (settings.default_max_in_flight > 0) {
      return Math.min(settings.default_max_in_flight, settings.concurrency);
    }
    return settings.concurrency;
  }

  private getSaturatedEndpointIds(settings: DeliveryConfig): string[] {
    const saturated: string[] = [];
    for (const [epId, count] of this.inFlightByEndpoint.entries()) {
      const cap = this.getEndpointInFlightCap(this.endpointCapOverrides.get(epId), settings);
      if (count >= cap) {
        saturated.push(epId);
      }
    }
    return saturated;
  }

  private incrementEndpointInFlight(endpointId: string, capOverride: number | null | undefined): void {
    this.inFlightByEndpoint.set(endpointId, (this.inFlightByEndpoint.get(endpointId) ?? 0) + 1);
    this.endpointCapOverrides.set(
      endpointId,
      typeof capOverride === 'number' && capOverride > 0 ? capOverride : null,
    );
  }

  private decrementEndpointInFlight(endpointId: string): void {
    const next = (this.inFlightByEndpoint.get(endpointId) ?? 1) - 1;
    if (next <= 0) {
      this.inFlightByEndpoint.delete(endpointId);
    } else {
      this.inFlightByEndpoint.set(endpointId, next);
    }
  }

  /**
   * Claim due deliveries safely across multiple worker pods using PostgreSQL
   * FOR UPDATE SKIP LOCKED, skipping endpoints currently at their in-flight cap
   * so slow receivers never starve healthy receivers.
   */
  async dispatchQueue(settings: DeliveryConfig): Promise<number> {
    await drainKafkaReplyOutbox(this.db, this.workerId);
    const availableSlots = Math.max(0, settings.concurrency - this.inFlightIds.size);
    if (availableSlots === 0) return 0;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const circuitCutoff = new Date(nowMs - settings.circuit_cooldown_ms).toISOString();
    const staleLockCutoff = new Date(nowMs - STALE_LOCK_MS).toISOString();
    const fetchLimit = Math.min(Math.max(availableSlots * 10, 200), 1000);
    const saturatedEndpointIds = this.getSaturatedEndpointIds(settings);

    // Fetch candidate due rows (excluding saturated endpoints + reclaiming stale locks) using SKIP LOCKED
    const dueDeliveries = await withTransaction(async (client) => {
      const res = await client.query(
        `WITH ranked AS (
           SELECT d.id,
                  ROW_NUMBER() OVER (
                    PARTITION BY d.endpoint_id
                    ORDER BY
                      CASE WHEN e.drain_policy = 'fifo' THEN COALESCE(d.next_retry_at, d.created_at) END ASC NULLS LAST,
                      CASE WHEN e.drain_policy = 'lifo' THEN COALESCE(d.next_retry_at, d.created_at) END DESC NULLS LAST,
                      CASE WHEN e.drain_policy = 'random' THEN random() END ASC NULLS LAST,
                      d.created_at ASC
                  ) AS rn
           FROM deliveries d
           JOIN endpoints e ON d.endpoint_id = e.id
           WHERE e.active = 1
             AND ${firstEligibleDueSql('d', '$1::timestamptz')}
             AND (
               (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= $1::timestamptz))
               OR (d.status = 'retrying' AND d.next_retry_at <= $1::timestamptz)
             )
             AND (
               e.circuit_state != 'open'
               OR e.circuit_last_failure_at IS NULL
               OR e.circuit_last_failure_at <= $2::timestamptz
             )
             AND (d.locked_at IS NULL OR d.locked_at < $3::timestamptz)
             AND NOT (d.endpoint_id = ANY($6::text[]))
         ),
         candidates AS (
           SELECT d.id, r.rn
           FROM deliveries d
           JOIN ranked r ON d.id = r.id
           ORDER BY r.rn ASC
           LIMIT $4
           FOR UPDATE OF d SKIP LOCKED
         ),
         claimed AS (
           UPDATE deliveries d
           SET locked_by = $5, locked_at = NOW(), lock_token = gen_random_uuid()::text
           FROM candidates c
           WHERE d.id = c.id
           RETURNING d.*, c.rn
         )
         SELECT c.*, e.name AS endpoint_name, COALESCE(c.endpoint_url_override, e.url) AS endpoint_url,
                e.dynamic AS endpoint_dynamic, e.http_method AS endpoint_http_method, e.headers AS endpoint_headers, e.timeout_ms AS endpoint_timeout,
                e.connect_timeout_ms AS endpoint_connect_timeout, e.allow_insecure_tls AS endpoint_allow_insecure_tls,
                e.max_retries AS endpoint_max_retries,
                e.rate_limit_count AS endpoint_rate_limit_count,
                e.rate_limit_window_sec AS endpoint_rate_limit_window_sec,
                e.max_in_flight AS endpoint_max_in_flight,
                e.drain_policy AS endpoint_drain_policy,
                e.batch_size AS endpoint_batch_size,
                e.batch_window_ms AS endpoint_batch_window_ms,
                e.transform_script AS endpoint_transform_script,
                e.transform_failure_policy AS endpoint_transform_failure_policy,
                e.kafka_reply_topic AS endpoint_kafka_reply_topic,
                r.id AS router_id,
                r.name AS router_name,
                r.transform_script AS router_transform_script,
                r.transform_failure_policy AS router_transform_failure_policy,
                ev.body AS event_body, ev.headers AS event_headers, ev.query AS event_query,
                ev.event_type AS event_type,
                ev.received_at AS event_received_at,
                ev.content_type AS event_content_type,
                ev.signature_valid AS event_signature_valid,
                ev.auth_token_valid AS event_auth_token_valid,
                s.id AS source_id,
                s.name AS source_name,
                s.provider AS source_provider,
                COALESCE(w.id, 'ws_default') AS workspace_id,
                COALESCE(w.slug, 'default') AS workspace_slug,
                COALESCE(ev.organization_id, w.organization_id, 'org_default') AS organization_id,
                o.transform_mode AS organization_transform_mode
         FROM claimed c
         JOIN endpoints e ON c.endpoint_id = e.id
         JOIN routers r ON c.router_id = r.id
         JOIN events ev ON c.event_id = ev.id
         JOIN sources s ON ev.source_id = s.id
         LEFT JOIN workspaces w ON w.id = ev.workspace_id
         LEFT JOIN organizations o ON o.id = COALESCE(ev.organization_id, w.organization_id, 'org_default')
         ORDER BY c.rn ASC`,
        [nowIso, circuitCutoff, staleLockCutoff, fetchLimit, this.workerId, saturatedEndpointIds],
      );
      return res.rows;
    });

    if (dueDeliveries.length === 0) {
      this.waitingBatches.clear();
      return 0;
    }

    const batchedByEndpoint = new Map<string, any[]>();
    const singles: any[] = [];
    this.waitingBatches.clear();

    for (const d of dueDeliveries) {
      if (
        Number(d.endpoint_dynamic) !== 1 &&
        d.endpoint_batch_size >= 2 &&
        d.endpoint_batch_window_ms >= 100
      ) {
        const batchKey = `${d.endpoint_id}:${d.router_id}:${d.endpoint_url}`;
        const list = batchedByEndpoint.get(batchKey);
        if (list) list.push(d);
        else batchedByEndpoint.set(batchKey, [d]);
      } else {
        singles.push(d);
      }
    }

    const releaseClaims: Array<{ id: string; lock_token: string | null }> = [];
    let dispatched = 0;
    let remainingSlots = availableSlots;

    // 1. Dispatch ready batches
    for (const group of batchedByEndpoint.values()) {
      const batchSize = group[0].endpoint_batch_size as number;
      const batchWindowMs = group[0].endpoint_batch_window_ms as number;
      const oldestMs = toMs(group[0].created_at);
      const ageMs = nowMs - oldestMs;

      const epId = group[0].endpoint_id as string;
      const epCap = this.getEndpointInFlightCap(group[0].endpoint_max_in_flight, settings);
      const epInFlight = this.inFlightByEndpoint.get(epId) ?? 0;

      if (remainingSlots <= 0 || epInFlight >= epCap) {
        for (const item of group) releaseClaims.push({ id: item.id, lock_token: item.lock_token ?? null });
        continue;
      }

      if (group.length < batchSize && ageMs < batchWindowMs) {
        const remaining = batchWindowMs - ageMs;
        this.waitingBatches.set(epId, {
          endpoint_id: epId,
          endpoint_url: group[0].endpoint_url,
          queued: group.length,
          batch_size: batchSize,
          flush_at: new Date(nowMs + remaining).toISOString(),
        });
        this.scheduleBatchFlush(remaining);
        for (const item of group) releaseClaims.push({ id: item.id, lock_token: item.lock_token ?? null });
        continue;
      }

      const slice = group.slice(0, batchSize);
      const overflow = group.slice(batchSize);
      for (const item of overflow) releaseClaims.push({ id: item.id, lock_token: item.lock_token ?? null });

      const batchKey = `batch:${slice[0].id}`;
      for (const item of slice) {
        this.inFlightIds.add(item.id);
        if (item.lock_token) this.ownedClaimTokens.set(item.id, item.lock_token);
      }
      this.incrementEndpointInFlight(epId, slice[0].endpoint_max_in_flight);
      this.inFlightDetails.set(batchKey, {
        id: batchKey,
        endpoint_id: epId,
        endpoint_url: slice[0].endpoint_url,
        started_at: new Date().toISOString(),
        is_batch: true,
        batch_size: slice.length,
      });
      remainingSlots--;
      dispatched += slice.length;
      this.totalDispatched += slice.length;

      let shouldRefill = false;
      const task = this.processBatch(slice, settings)
        .then((didWork) => {
          shouldRefill = didWork;
          if (didWork) {
            this.totalCompleted += slice.length;
            this.lastCompletedAt = new Date().toISOString();
          }
        })
        .catch((err) => {
          this.recordError(err);
          console.error(`[hookrelay-worker] Batch delivery error for ${epId}:`, err);
        })
        .finally(async () => {
          for (const item of slice) {
            this.inFlightIds.delete(item.id);
            if (this.ownedClaimTokens.get(item.id) === item.lock_token) {
              this.ownedClaimTokens.delete(item.id);
            }
          }
          this.decrementEndpointInFlight(epId);
          this.inFlightDetails.delete(batchKey);
          this.inFlightPromises.delete(task);
          if (shouldRefill) this.wake();
        });

      this.inFlightPromises.add(task);
    }

    // 2. Dispatch individual deliveries up to global and per-endpoint concurrency caps
    for (const d of singles) {
      const epId = d.endpoint_id as string;
      const epCap = this.getEndpointInFlightCap(d.endpoint_max_in_flight, settings);
      const epInFlight = this.inFlightByEndpoint.get(epId) ?? 0;

      if (remainingSlots <= 0 || epInFlight >= epCap) {
        releaseClaims.push({ id: d.id, lock_token: d.lock_token ?? null });
        continue;
      }
      this.inFlightIds.add(d.id);
      if (d.lock_token) this.ownedClaimTokens.set(d.id, d.lock_token);
      this.incrementEndpointInFlight(epId, d.endpoint_max_in_flight);
      this.inFlightDetails.set(d.id, {
        id: d.id,
        endpoint_id: epId,
        endpoint_url: d.endpoint_url,
        started_at: new Date().toISOString(),
        is_batch: false,
        batch_size: 1,
      });
      remainingSlots--;
      dispatched++;
      this.totalDispatched++;

      let shouldRefill = false;
      const task = this.processDelivery(d, settings)
        .then((didWork) => {
          shouldRefill = didWork;
          if (didWork) {
            this.totalCompleted++;
            this.lastCompletedAt = new Date().toISOString();
          }
        })
        .catch((err) => {
          this.recordError(err);
          console.error(`[hookrelay-worker] Delivery error for ${d.id}:`, err);
        })
        .finally(() => {
          this.inFlightIds.delete(d.id);
          if (this.ownedClaimTokens.get(d.id) === d.lock_token) {
            this.ownedClaimTokens.delete(d.id);
          }
          this.decrementEndpointInFlight(epId);
          this.inFlightDetails.delete(d.id);
          this.inFlightPromises.delete(task);
          if (shouldRefill) this.wake();
        });

      this.inFlightPromises.add(task);
    }

    // Release unclaimed overflow or waiting-batch rows fenced by claim token
    if (releaseClaims.length > 0) {
      await this.releaseLocks(releaseClaims);
    }

    if (dispatched > 0) {
      this.lastDispatchAt = new Date().toISOString();
      this.lastDispatchCount = dispatched;
    }

    return dispatched;
  }

  private async releaseLocks(items: Array<{ id: string; lock_token?: string | null }>): Promise<void> {
    if (items.length === 0) return;
    const withToken = items.filter((i): i is { id: string; lock_token: string } => Boolean(i.lock_token));
    const withoutToken = items.filter((i) => !i.lock_token).map((i) => i.id);

    if (withToken.length > 0) {
      const ids = withToken.map((i) => i.id);
      const tokens = withToken.map((i) => i.lock_token);
      await this.db.query(
        `UPDATE deliveries d
         SET locked_by = NULL, locked_at = NULL, lock_token = NULL
         FROM unnest($1::text[], $2::text[]) AS t(id, lock_token)
         WHERE d.id = t.id AND d.lock_token = t.lock_token`,
        [ids, tokens],
      );
    }
    if (withoutToken.length > 0) {
      await this.db.query(
        'UPDATE deliveries SET locked_by = NULL, locked_at = NULL, lock_token = NULL WHERE id = ANY($1::text[]) AND lock_token IS NULL',
        [withoutToken],
      );
    }
  }

  private async processBatch(batch: any[], settings: DeliveryConfig): Promise<boolean> {
    const first = batch[0];
    if (!(await this.circuitBreaker.canDeliver(first.endpoint_id))) {
      await this.releaseLocks(batch.map((d) => ({ id: d.id, lock_token: d.lock_token ?? null })));
      return false;
    }

    const limitResult = await this.rateLimiter.consume(
      first.endpoint_id,
      first.endpoint_rate_limit_count,
      first.endpoint_rate_limit_window_sec,
    );

    if (!limitResult.allowed) {
      metrics.recordDeliveryRateLimited(first.endpoint_id);
      const nextRetryAt = new Date(Date.now() + limitResult.retryAfterMs).toISOString();
      const message = `Rate limited (${first.endpoint_rate_limit_count} per ${first.endpoint_rate_limit_window_sec}s); deferred`;
      for (const d of batch) {
        const res = await this.db.query(
          `UPDATE deliveries
           SET next_retry_at = $1, last_error = $2, locked_by = NULL, locked_at = NULL, lock_token = NULL
           WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
          [nextRetryAt, message, d.id, d.lock_token ?? null],
        );
        if ((res.rowCount ?? 0) === 0) {
          console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale rate-limit defer for delivery ${d.id}`);
          continue;
        }
        deliveryEvents.emit('delivery:update', {
          id: d.id,
          event_id: d.event_id,
          endpoint_id: d.endpoint_id,
          endpoint_url: d.endpoint_url,
          status: d.status,
          attempts: d.attempts,
          next_retry_at: nextRetryAt,
          last_status_code: d.last_status_code,
          last_error: message,
          completed_at: d.completed_at,
        });
      }
      return true;
    }

    const rawEndpointHeaders = first.endpoint_headers ? JSON.parse(first.endpoint_headers) : {};
    const firstEventHeaders: Record<string, string> = first.event_headers ? JSON.parse(first.event_headers) : {};
    const batchCtx = buildDeliveryContext({
      source: { id: first.source_id ?? null, name: first.source_name ?? '', provider: first.source_provider ?? 'generic' },
      endpoint: {
        id: first.endpoint_id,
        url: first.endpoint_url,
        drain_policy: first.endpoint_drain_policy,
        batch_size: first.endpoint_batch_size ?? null,
        batch_window_ms: first.endpoint_batch_window_ms ?? null,
        dynamic: Number(first.endpoint_dynamic) === 1,
      },
      router: { id: first.router_id ?? null, name: first.router_name ?? '' },
      workspace: { id: first.workspace_id ?? 'ws_default', slug: first.workspace_slug ?? 'default' },
      requestHeaders: firstEventHeaders,
      rawBody: first.event_body,
      query: first.router_transformed_query ?? first.event_query ?? '',
      contentType: first.event_content_type ?? null,
      receivedAt: first.event_received_at ?? null,
      signatureValid: first.event_signature_valid ?? null,
      eventId: first.event_id,
      eventType: first.event_type ?? null,
      deliveryId: first.id,
      attempts: first.attempts ?? 0,
      isBatch: true,
      batchSize: batch.length,
    });
    const endpointHeaders = renderHeadersTemplate(rawEndpointHeaders, batchCtx);
    const eventsEnvelope: unknown[] = [];
    const deliverableBatch: any[] = [];

    for (const d of batch) {
      let bodyStr: string = d.router_transformed_body ?? d.event_body;
      let queryStr: string = d.router_transformed_query ?? d.event_query ?? '';
      let eventHeaders: Record<string, string> = d.event_headers ? JSON.parse(d.event_headers) : {};
      if (d.router_transformed_headers) {
        try {
          eventHeaders = { ...eventHeaders, ...JSON.parse(d.router_transformed_headers) };
        } catch {
          // Keep original event headers when stored router headers are invalid.
        }
      }
      delete eventHeaders['connection'];
      delete eventHeaders['host'];
      delete eventHeaders['content-length'];

      const scripts = [
        ...(d.router_transformed_body == null
          ? [{ script: d.router_transform_script, label: 'router' }]
          : []),
        { script: d.endpoint_transform_script, label: 'endpoint' },
      ];
      let transformFailed = false;
      for (const stage of scripts) {
        if (!stage.script || !String(stage.script).trim()) continue;
        try {
          const eventCtx = buildDeliveryContext({
            source: { id: d.source_id ?? null, name: d.source_name ?? '', provider: d.source_provider ?? 'generic' },
            endpoint: {
              id: d.endpoint_id,
              url: d.endpoint_url,
              drain_policy: d.endpoint_drain_policy,
              batch_size: d.endpoint_batch_size ?? null,
              batch_window_ms: d.endpoint_batch_window_ms ?? null,
              dynamic: Number(d.endpoint_dynamic) === 1,
            },
            router: { id: d.router_id ?? null, name: d.router_name ?? '' },
            workspace: { id: d.workspace_id ?? 'ws_default', slug: d.workspace_slug ?? 'default' },
            requestHeaders: eventHeaders,
            rawBody: bodyStr,
            query: queryStr,
            contentType: d.event_content_type ?? null,
            receivedAt: d.event_received_at ?? null,
            signatureValid: d.event_signature_valid ?? null,
            eventId: d.event_id,
            eventType: d.event_type ?? null,
            deliveryId: d.id,
            attempts: d.attempts ?? 0,
            isBatch: true,
            batchSize: batch.length,
          });
          const transformed = applyTransform(stage.script, {
            body: bodyStr,
            headers: eventHeaders,
            query: queryStr,
            eventType: d.event_type ?? null,
            sourceName: d.source_name ?? '',
            context: eventCtx,
            organizationId: d.organization_id ?? undefined,
            transformMode: d.organization_transform_mode ?? null,
          });
          const excludedByRouter =
            stage.label === 'router' && deliveryExcludedByDecisions(d, transformed.decisions);
          if (stage.label === 'endpoint') {
            for (const endpointId of Object.keys(transformed.decisions.endpoint_urls ?? {})) {
              if (endpointId !== d.endpoint_id) {
                throw new Error(`Transform returned an unknown endpoint id "${endpointId}".`);
              }
            }
          }
          // Batching is disabled for dynamic endpoints, so this only guards against invalid overrides.
          resolveDynamicEndpointUrl(
            transformed.decisions,
            d.endpoint_id,
            false,
            Number(d.event_signature_valid) === 1 || Number(d.event_auth_token_valid) === 1,
          );
          if (transformed.dropped || excludedByRouter) {
            const skipMsg = transformed.dropped
              ? transformed.dropReason
                ? `Filtered by ${stage.label} transform: ${transformed.dropReason}`
                : `Filtered by ${stage.label} transform`
              : 'Filtered by router transform: endpoint excluded';
            const completedAt = new Date().toISOString();
            const res = await this.db.query(
              `UPDATE deliveries SET status = 'dead', next_retry_at = NULL, last_status_code = NULL,
               last_response_body = '', last_error = $1, completed_at = $2, locked_by = NULL, locked_at = NULL, lock_token = NULL
               WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
              [skipMsg, completedAt, d.id, d.lock_token ?? null],
            );
            if ((res.rowCount ?? 0) === 0) {
              console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale transform-drop update for delivery ${d.id}`);
            } else {
              deliveryEvents.emit('delivery:update', {
                id: d.id,
                event_id: d.event_id,
                endpoint_id: d.endpoint_id,
                endpoint_url: d.endpoint_url,
                status: 'dead',
                attempts: d.attempts,
                next_retry_at: null,
                last_status_code: null,
                last_error: skipMsg,
                completed_at: completedAt,
              });
            }
            transformFailed = true;
            break;
          }
          if (stage.label === 'router' && d.max_retries == null && transformed.decisions.max_retries != null) {
            d.max_retries = transformed.decisions.max_retries;
          }
          bodyStr = transformed.body;
          eventHeaders = transformed.headers;
          queryStr = transformed.query;
        } catch (err) {
          const errorMsg = `${stage.label} transform error: ${(err as Error).message}`;
          if (transformPolicyForStage(d, stage.label) === 'passthrough') {
            continue;
          }
          const res = await this.db.query(
            `UPDATE deliveries SET status = 'transform_failed', next_retry_at = NULL, last_status_code = NULL,
             last_response_body = '', last_error = $1, completed_at = NULL, transform_failed_stage = $2,
             locked_by = NULL, locked_at = NULL, lock_token = NULL
             WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
            [errorMsg, stage.label, d.id, d.lock_token ?? null],
          );
          if ((res.rowCount ?? 0) > 0) {
            metrics.recordDelivery('transform_failed');
            deliveryEvents.emit('delivery:update', {
              id: d.id,
              event_id: d.event_id,
              endpoint_id: d.endpoint_id,
              endpoint_url: d.endpoint_url,
              status: 'transform_failed',
              attempts: d.attempts,
              next_retry_at: null,
              last_status_code: null,
              last_error: errorMsg,
              completed_at: null,
            });
          } else {
            console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale transform-error update for delivery ${d.id}`);
          }
          transformFailed = true;
          break;
        }
      }
      if (transformFailed) continue;

      let payloadVal: unknown = bodyStr;
      try {
        payloadVal = JSON.parse(bodyStr);
      } catch {
        payloadVal = bodyStr;
      }

      eventsEnvelope.push({
        delivery_id: d.id,
        event_id: d.event_id,
        event_type: d.event_type ?? null,
        source: d.source_name ?? '',
        received_at: d.event_received_at instanceof Date ? d.event_received_at.toISOString() : d.event_received_at,
        headers: eventHeaders,
        query: queryStr,
        payload: payloadVal,
      });
      deliverableBatch.push({ ...d, outgoing_query: queryStr });
    }

    if (eventsEnvelope.length === 0) return true;
    const timeout = first.endpoint_timeout;
    const connectTimeout = Number(first.endpoint_connect_timeout);
    const allowInsecureTls = Number(first.endpoint_allow_insecure_tls) === 1;

    let status: Delivery['status'] = 'failed';
    let statusCode: number | null = null;
    let responseBody = '';
    let responseHeaders: Record<string, string> | null = null;
    let errorMsg: string | null = null;
    const deliveryStart = performance.now();
    const httpMethod = first.endpoint_http_method === 'GET' ? 'GET' : 'POST';
    const batchPayload = {
      batch: true,
      count: eventsEnvelope.length,
      sent_at: new Date().toISOString(),
      events: eventsEnvelope,
    };
    const outHeaders: Record<string, string> = {
      ...endpointHeaders,
      'x-hookrelay-batch': 'true',
      'x-hookrelay-batch-size': String(eventsEnvelope.length),
    };
      let targetUrl: string = first.endpoint_url;
      let requestBody: string | undefined;
      const snapshotBody = JSON.stringify(batchPayload);
      const batchQueries = deliverableBatch.map((item) => item.outgoing_query ?? '');
      const sharedQuery = batchQueries.every((item) => item === batchQueries[0]) ? (batchQueries[0] ?? '') : '';

      try {
        targetUrl = appendRawQueryToUrl(first.endpoint_url, sharedQuery);
        if (httpMethod === 'GET') {
          delete outHeaders['content-type'];
          delete outHeaders['content-length'];
        } else {
          outHeaders['content-type'] = outHeaders['content-type'] || 'application/json';
          requestBody = snapshotBody;
        }

      const response = await deliverHttp({
        url: targetUrl,
        method: httpMethod,
        headers: outHeaders,
        body: requestBody,
        timeoutMs: timeout,
        connectTimeoutMs: Math.min(connectTimeout, timeout),
        allowInsecureTls,
      });

      statusCode = response.statusCode;
      responseBody = response.body;
      responseHeaders = response.headers ?? null;

      if (statusCode !== null && statusCode >= 200 && statusCode < 300) {
        status = 'success';
        await this.circuitBreaker.recordSuccess(first.endpoint_id);
      } else {
        status = 'failed';
        await this.circuitBreaker.recordFailure(first.endpoint_id);
      }
    } catch (err: any) {
      await this.circuitBreaker.recordFailure(first.endpoint_id);
      errorMsg = err?.message || 'Network error';
    }

    const durationMs = performance.now() - deliveryStart;
    const completedAt = new Date().toISOString();
    const cappedBody = responseBody.substring(0, 10000);

    for (const d of deliverableBatch) {
      const attempts = d.attempts + 1;
      let nextStatus: Delivery['status'] = status;
      let nextRetryAt: string | null = null;

      if (status === 'failed') {
        const maxRetries = d.max_retries ?? d.endpoint_max_retries ?? settings.default_max_retries;
        if (attempts < maxRetries && shouldRetry(statusCode ?? -1)) {
          nextStatus = 'retrying';
          const delay = getNextRetryDelay(attempts, {
            baseDelayMs: settings.retry_base_delay_ms,
            maxDelayMs: settings.retry_max_delay_ms,
            jitterFactor: settings.retry_jitter_factor,
            backoffMultiplier: settings.retry_backoff_multiplier,
          });
          nextRetryAt = new Date(Date.now() + delay).toISOString();
        } else {
          nextStatus = 'dead';
        }
      }

      const updRes = await this.db.query(
        `UPDATE deliveries
         SET status = $1, attempts = $2, next_retry_at = $3, last_status_code = $4,
             last_response_body = $5, last_error = $6, completed_at = $7,
             locked_by = NULL, locked_at = NULL, lock_token = NULL
         WHERE id = $8 AND lock_token IS NOT DISTINCT FROM $9`,
        [nextStatus, attempts, nextRetryAt, statusCode, cappedBody, errorMsg, completedAt, d.id, d.lock_token ?? null],
      );
      if ((updRes.rowCount ?? 0) === 0) {
        console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale batch completion for delivery ${d.id}`);
        continue;
      }
      await recordDeliveryAttempt(this.db, {
        deliveryId: d.id,
        attempt: attempts,
        status: status === 'success' ? 'success' : 'failed',
        requestMethod: httpMethod,
        requestUrl: targetUrl,
        requestHeaders: outHeaders,
        requestBody: snapshotBody,
        responseStatus: statusCode,
        responseHeaders,
        responseBody,
        error: errorMsg,
        durationMs,
        attemptedAt: completedAt,
      });
      metrics.recordDelivery(nextStatus, durationMs);
      const payload = {
        id: d.id,
        event_id: d.event_id,
        endpoint_id: d.endpoint_id,
        endpoint_url: d.endpoint_url,
        status: nextStatus,
        attempts,
        next_retry_at: nextRetryAt,
        last_status_code: statusCode,
        last_error: errorMsg,
        completed_at: completedAt,
      };
      deliveryEvents.emit('delivery:update', payload);
      await this.db.query("SELECT pg_notify('hookrelay_delivery_update', $1)", [d.id]).catch(() => {});
      await this.publishKafkaReply(d, {
        status: nextStatus,
        attempt: attempts,
        responseStatus: statusCode,
        responseHeaders,
        responseBody,
        error: errorMsg,
        durationMs,
        completedAt,
        batch: true,
        batchSize: deliverableBatch.length,
      });
    }

    return true;
  }

  private async processDelivery(d: any, settings: DeliveryConfig): Promise<boolean> {
    if (!(await this.circuitBreaker.canDeliver(d.endpoint_id))) {
      await this.releaseLocks([{ id: d.id, lock_token: d.lock_token ?? null }]);
      return false;
    }

    const limitResult = await this.rateLimiter.consume(
      d.endpoint_id,
      d.endpoint_rate_limit_count,
      d.endpoint_rate_limit_window_sec,
    );

    if (!limitResult.allowed) {
      metrics.recordDeliveryRateLimited(d.endpoint_id);
      const nextRetryAt = new Date(Date.now() + limitResult.retryAfterMs).toISOString();
      const message = `Rate limited (${d.endpoint_rate_limit_count} per ${d.endpoint_rate_limit_window_sec}s); deferred`;
      const res = await this.db.query(
        `UPDATE deliveries
         SET next_retry_at = $1, last_error = $2, locked_by = NULL, locked_at = NULL, lock_token = NULL
         WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
        [nextRetryAt, message, d.id, d.lock_token ?? null],
      );
      if ((res.rowCount ?? 0) === 0) {
        console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale rate-limit defer for delivery ${d.id}`);
        return false;
      }

      deliveryEvents.emit('delivery:update', {
        id: d.id,
        event_id: d.event_id,
        endpoint_id: d.endpoint_id,
        endpoint_url: d.endpoint_url,
        status: d.status,
        attempts: d.attempts,
        next_retry_at: nextRetryAt,
        last_status_code: d.last_status_code,
        last_error: message,
        completed_at: d.completed_at,
      });
      return true;
    }

    await this.deliver(d, settings);
    return true;
  }

  private async deliver(d: any, settings: DeliveryConfig): Promise<void> {
    const rawEndpointHeaders = d.endpoint_headers ? JSON.parse(d.endpoint_headers) : {};
    let eventHeaders = d.event_headers ? JSON.parse(d.event_headers) : {};
    if (d.router_transformed_headers) {
      try {
        eventHeaders = { ...eventHeaders, ...JSON.parse(d.router_transformed_headers) };
      } catch {
        // Keep original event headers when stored router headers are invalid.
      }
    }
    const deliveryCtx = buildDeliveryContext({
      source: { id: d.source_id ?? null, name: d.source_name ?? '', provider: d.source_provider ?? 'generic' },
      endpoint: {
        id: d.endpoint_id,
        url: d.endpoint_url,
        drain_policy: d.endpoint_drain_policy,
        batch_size: d.endpoint_batch_size ?? null,
        batch_window_ms: d.endpoint_batch_window_ms ?? null,
        dynamic: Number(d.endpoint_dynamic) === 1,
      },
      router: { id: d.router_id ?? null, name: d.router_name ?? '' },
      workspace: { id: d.workspace_id ?? 'ws_default', slug: d.workspace_slug ?? 'default' },
      requestHeaders: eventHeaders,
      rawBody: d.event_body,
      query: d.router_transformed_query ?? d.event_query ?? '',
      contentType: d.event_content_type ?? null,
      receivedAt: d.event_received_at ?? null,
      signatureValid: d.event_signature_valid ?? null,
      eventId: d.event_id,
      eventType: d.event_type ?? null,
      deliveryId: d.id,
      attempts: d.attempts ?? 0,
      isBatch: false,
      batchSize: 1,
    });
    const endpointHeaders = renderHeadersTemplate(rawEndpointHeaders, deliveryCtx);

    const headers: Record<string, string> = {
      'content-type': d.event_content_type || 'application/json',
      ...eventHeaders,
      ...endpointHeaders,
      'x-hookrelay-delivery-id': d.id,
      'x-hookrelay-event-id': d.event_id,
      'x-hookrelay-attempt': (d.attempts + 1).toString(),
    };

    delete headers['connection'];
    delete headers['host'];
    delete headers['content-length'];

    const timeout = d.endpoint_timeout;
    const connectTimeout = Number(d.endpoint_connect_timeout);
    const allowInsecureTls = Number(d.endpoint_allow_insecure_tls) === 1;

    let outgoingBody: string = d.router_transformed_body ?? d.event_body;
    let outgoingQuery: string = d.router_transformed_query ?? d.event_query ?? '';
    let outgoingHeaders: Record<string, string> = headers;
    let status: Delivery['status'] = 'failed';
    let statusCode: number | null = null;
    let responseBody = '';
    let responseHeaders: Record<string, string> | null = null;
    let errorMsg: string | null = null;
    const deliveryStart = performance.now();

    const singleScripts = [
      ...(d.router_transformed_body == null
        ? [{ script: d.router_transform_script, label: 'router' }]
        : []),
      { script: d.endpoint_transform_script, label: 'endpoint' },
    ];
    for (const stage of singleScripts) {
      if (!stage.script || !String(stage.script).trim()) continue;
      try {
        const transformed = applyTransform(stage.script, {
          body: outgoingBody,
          headers: outgoingHeaders,
          query: outgoingQuery,
          eventType: d.event_type ?? null,
          sourceName: d.source_name ?? '',
          context: { ...deliveryCtx, headers: outgoingHeaders, payload: undefined },
          organizationId: d.organization_id ?? undefined,
          transformMode: d.organization_transform_mode ?? null,
        });
        const excludedByRouter =
          stage.label === 'router' && deliveryExcludedByDecisions(d, transformed.decisions);
        if (stage.label === 'endpoint') {
          for (const endpointId of Object.keys(transformed.decisions.endpoint_urls ?? {})) {
            if (endpointId !== d.endpoint_id) {
              throw new Error(`Transform returned an unknown endpoint id "${endpointId}".`);
            }
          }
        }
        const resolvedUrl = resolveDynamicEndpointUrl(
          transformed.decisions,
          d.endpoint_id,
          Number(d.endpoint_dynamic) === 1,
          Number(d.event_signature_valid) === 1 || Number(d.event_auth_token_valid) === 1,
        );
        if (resolvedUrl) {
          d.endpoint_url = resolvedUrl;
          const update = await this.db.query(
            `UPDATE deliveries SET endpoint_url_override = $1
             WHERE id = $2 AND lock_token IS NOT DISTINCT FROM $3`,
            [resolvedUrl, d.id, d.lock_token ?? null],
          );
          if ((update.rowCount ?? 0) === 0) {
            console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale dynamic URL update for delivery ${d.id}`);
            return;
          }
        }
        if (transformed.dropped || excludedByRouter) {
          const skipMsg = transformed.dropped
            ? transformed.dropReason
              ? `Filtered by ${stage.label} transform: ${transformed.dropReason}`
              : `Filtered by ${stage.label} transform`
            : 'Filtered by router transform: endpoint excluded';
          const completedAt = new Date().toISOString();
          const res = await this.db.query(
            `UPDATE deliveries SET status = 'dead', next_retry_at = NULL, last_status_code = NULL,
             last_response_body = '', last_error = $1, completed_at = $2, locked_by = NULL, locked_at = NULL, lock_token = NULL
             WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
            [skipMsg, completedAt, d.id, d.lock_token ?? null],
          );
          if ((res.rowCount ?? 0) === 0) {
            console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale transform-drop update for delivery ${d.id}`);
            return;
          }
          deliveryEvents.emit('delivery:update', {
            id: d.id,
            event_id: d.event_id,
            endpoint_id: d.endpoint_id,
            endpoint_url: d.endpoint_url,
            status: 'dead',
            attempts: d.attempts,
            next_retry_at: null,
            last_status_code: null,
            last_error: skipMsg,
            completed_at: completedAt,
          });
          return;
        }
        if (stage.label === 'router' && d.max_retries == null && transformed.decisions.max_retries != null) {
          d.max_retries = transformed.decisions.max_retries;
        }
        outgoingBody = transformed.body;
        outgoingHeaders = transformed.headers;
        outgoingQuery = transformed.query;
      } catch (err) {
        errorMsg = `${stage.label} transform error: ${(err as Error).message}`;
        if (transformPolicyForStage(d, stage.label) === 'passthrough') {
          continue;
        }
        const res = await this.db.query(
          `UPDATE deliveries SET status = 'transform_failed', next_retry_at = NULL, last_status_code = NULL,
           last_response_body = '', last_error = $1, completed_at = NULL, transform_failed_stage = $2,
           locked_by = NULL, locked_at = NULL, lock_token = NULL
           WHERE id = $3 AND lock_token IS NOT DISTINCT FROM $4`,
          [errorMsg, stage.label, d.id, d.lock_token ?? null],
        );
        if ((res.rowCount ?? 0) === 0) {
          console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale transform-error update for delivery ${d.id}`);
          return;
        }
        metrics.recordDelivery('transform_failed');
        deliveryEvents.emit('delivery:update', {
          id: d.id,
          event_id: d.event_id,
          endpoint_id: d.endpoint_id,
          endpoint_url: d.endpoint_url,
          status: 'transform_failed',
          attempts: d.attempts,
          next_retry_at: null,
          last_status_code: null,
          last_error: errorMsg,
          completed_at: null,
        });
        return;
      }
    }

    const httpMethod = d.endpoint_http_method === 'GET' ? 'GET' : 'POST';
    let targetUrl: string = d.endpoint_url;
    let requestHeaders = outgoingHeaders;
    let requestBody: string | undefined = outgoingBody;

    try {
      targetUrl = appendRawQueryToUrl(d.endpoint_url, outgoingQuery);
      if (httpMethod === 'GET') {
        requestHeaders = { ...outgoingHeaders };
        delete requestHeaders['content-type'];
        delete requestHeaders['content-length'];
        requestBody = undefined;
      }

      const response = await deliverHttp({
        url: targetUrl,
        method: httpMethod,
        headers: requestHeaders,
        body: requestBody,
        timeoutMs: timeout,
        connectTimeoutMs: Math.min(connectTimeout, timeout),
        allowInsecureTls,
      });

      statusCode = response.statusCode;
      responseBody = response.body;
      responseHeaders = response.headers ?? null;

      if (statusCode !== null && statusCode >= 200 && statusCode < 300) {
        status = 'success';
        await this.circuitBreaker.recordSuccess(d.endpoint_id);
      } else {
        status = 'failed';
        await this.circuitBreaker.recordFailure(d.endpoint_id);
      }
    } catch (err: any) {
      await this.circuitBreaker.recordFailure(d.endpoint_id);
      errorMsg = err?.message || 'Network error';
    }

    const attempts = d.attempts + 1;
    const completedAt = new Date().toISOString();
    let nextRetryAt: string | null = null;

    if (status === 'failed') {
      const maxRetries = d.max_retries ?? d.endpoint_max_retries ?? settings.default_max_retries;
      if (attempts < maxRetries && shouldRetry(statusCode ?? -1)) {
        status = 'retrying';
        const delay = getNextRetryDelay(attempts, {
          baseDelayMs: settings.retry_base_delay_ms,
          maxDelayMs: settings.retry_max_delay_ms,
          jitterFactor: settings.retry_jitter_factor,
          backoffMultiplier: settings.retry_backoff_multiplier,
        });
        nextRetryAt = new Date(Date.now() + delay).toISOString();
      } else {
        status = 'dead';
      }
    }

    const updRes = await this.db.query(
      `UPDATE deliveries
       SET status = $1, attempts = $2, next_retry_at = $3, last_status_code = $4,
           last_response_body = $5, last_error = $6, completed_at = $7,
           locked_by = NULL, locked_at = NULL, lock_token = NULL
       WHERE id = $8 AND lock_token IS NOT DISTINCT FROM $9`,
      [status, attempts, nextRetryAt, statusCode, responseBody.substring(0, 10000), errorMsg, completedAt, d.id, d.lock_token ?? null],
    );
    if ((updRes.rowCount ?? 0) === 0) {
      console.warn(`[hookrelay-worker:${this.workerId}] Ignored stale delivery completion for ${d.id}`);
      return;
    }
    const durationMs = performance.now() - deliveryStart;
    await recordDeliveryAttempt(this.db, {
      deliveryId: d.id,
      attempt: attempts,
      status: statusCode !== null && statusCode >= 200 && statusCode < 300 ? 'success' : 'failed',
      requestMethod: httpMethod,
      requestUrl: targetUrl,
      requestHeaders,
      requestBody: outgoingBody,
      responseStatus: statusCode,
      responseHeaders,
      responseBody,
      error: errorMsg,
      durationMs,
      attemptedAt: completedAt,
    });
    metrics.recordDelivery(status, durationMs);

    deliveryEvents.emit('delivery:update', {
      id: d.id,
      event_id: d.event_id,
      endpoint_id: d.endpoint_id,
      endpoint_url: d.endpoint_url,
      status,
      attempts,
      next_retry_at: nextRetryAt,
      last_status_code: statusCode,
      last_error: errorMsg,
      completed_at: completedAt,
    });
    await this.db.query("SELECT pg_notify('hookrelay_delivery_update', $1)", [d.id]).catch(() => {});
    await this.publishKafkaReply(d, {
      status,
      attempt: attempts,
      responseStatus: statusCode,
      responseHeaders,
      responseBody,
      error: errorMsg,
      durationMs,
      completedAt,
      batch: false,
      batchSize: 1,
    });
  }

  private async publishKafkaReply(
    d: any,
    outcome: {
      status: Delivery['status'];
      attempt: number;
      responseStatus: number | null;
      responseHeaders: Record<string, string> | null;
      responseBody: string;
      error: string | null;
      durationMs: number;
      completedAt: string;
      batch: boolean;
      batchSize: number;
    },
  ): Promise<void> {
    if (outcome.status !== 'success' && outcome.status !== 'dead') return;
    const topic = typeof d.endpoint_kafka_reply_topic === 'string' ? d.endpoint_kafka_reply_topic : null;
    if (!topic) return;
    await enqueueKafkaReply(this.db, {
      topic,
      eventId: d.event_id,
      deliveryId: d.id,
      endpointId: d.endpoint_id,
      endpointName: d.endpoint_name ?? null,
      endpointUrl: d.endpoint_url,
      source: d.source_name ?? '',
      workspace: d.workspace_slug ?? 'default',
      status: outcome.status,
      attempt: outcome.attempt,
      responseStatus: outcome.responseStatus,
      responseHeaders: outcome.responseHeaders,
      responseBody: outcome.responseBody,
      error: outcome.error,
      durationMs: outcome.durationMs,
      completedAt: outcome.completedAt,
      batch: outcome.batch,
      batchSize: outcome.batchSize,
    });
  }
}
