import { EventEmitter } from 'node:events';
import type { Database, Statement } from 'better-sqlite3';
import type { HookdashConfig, Delivery, DeliveryConfig } from '../types/index.js';
import { getDatabase } from '../db/connection.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { getNextRetryDelay, shouldRetry } from './retry.js';
import { getDeliverySettings, settingsEvents } from './settings.js';
import { EndpointRateLimiter } from './rate-limiter.js';
import { applyTransform } from './transform.js';
import { metrics } from '../metrics.js';

export const deliveryEvents = new EventEmitter();

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return Date.now();
  const normalized = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

export class DeliveryWorker {
  private db: Database;
  private configDefaults: DeliveryConfig;
  private cachedSettings: DeliveryConfig;
  private intervalId: NodeJS.Timeout | null = null;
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
  private inFlightDetails = new Map<string, {
    id: string;
    endpoint_id: string;
    endpoint_url: string;
    started_at: string;
    is_batch: boolean;
    batch_size: number;
  }>();
  private waitingBatches = new Map<string, {
    endpoint_id: string;
    endpoint_url: string;
    queued: number;
    batch_size: number;
    flush_at: string;
  }>();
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

  // Lazily pre-compiled SQLite statements
  private selectDueEmptyStmt: Statement | null = null;
  private updateDeliveryStmt: Statement | null = null;
  private deferDeliveryStmt: Statement | null = null;

  private readonly onQueueWake = (): void => {
    this.wake();
  };

  private readonly onSettingsUpdated = (next: DeliveryConfig): void => {
    this.applySettings(next);
    this.wake();
  };

  constructor(config: HookdashConfig, rateLimiter?: EndpointRateLimiter) {
    this.db = getDatabase(config);
    this.configDefaults = config.delivery;
    this.cachedSettings = getDeliverySettings(this.db, this.configDefaults);
    this.pollInterval = this.cachedSettings.poll_interval;
    this.circuitBreaker = new CircuitBreaker(this.db, {
      failureThreshold: this.cachedSettings.circuit_failure_threshold,
      cooldownMs: this.cachedSettings.circuit_cooldown_ms,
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

  getDiagnostics() {
    const now = Date.now();
    return {
      running: this.isStarted,
      started_at: this.startedAt,
      poll_interval_ms: this.pollInterval,
      concurrency: this.cachedSettings.concurrency,
      in_flight_count: this.inFlightIds.size,
      available_slots: Math.max(0, this.cachedSettings.concurrency - this.inFlightIds.size),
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

  forceWake(): { dispatched: number; in_flight_count: number } {
    this.lastTickAt = new Date().toISOString();
    const dispatched = this.dispatchQueue(this.cachedSettings);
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
      console.log(`[hookdash-worker] Updated poll interval to ${settings.poll_interval}ms`);
    }
  }

  private scheduleBatchFlush(delayMs: number): void {
    if (!this.isStarted) return;
    const clamped = Math.max(10, Math.ceil(delayMs));
    const targetAt = Date.now() + clamped;
    if (this.batchFlushTimerId && this.batchFlushAtMs <= targetAt) {
      return;
    }
    if (this.batchFlushTimerId) {
      clearTimeout(this.batchFlushTimerId);
    }
    this.batchFlushAtMs = targetAt;
    this.batchFlushTimerId = setTimeout(() => {
      this.batchFlushTimerId = null;
      this.batchFlushAtMs = Infinity;
      this.wake();
    }, clamped);
    this.batchFlushTimerId.unref?.();
  }

  /**
   * Wake the worker to dispatch newly queued or freed-slot deliveries immediately.
   */
  wake(): void {
    if (!this.isStarted || this.immediateScheduled) return;
    if (this.inFlightIds.size >= this.cachedSettings.concurrency) return;

    this.immediateScheduled = true;
    this.immediateId = setImmediate(() => {
      this.immediateScheduled = false;
      this.immediateId = null;
      if (!this.isStarted || this.isScheduling) return;
      this.isScheduling = true;
      try {
        this.lastTickAt = new Date().toISOString();
        this.dispatchQueue(this.cachedSettings);
      } catch (err) {
        this.recordError(err);
        console.error('[hookdash-worker] Error processing queue:', err);
      } finally {
        this.isScheduling = false;
      }
    });
  }

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;
    this.startedAt = new Date().toISOString();

    deliveryEvents.on('queue:wake', this.onQueueWake);
    settingsEvents.on('settings:updated', this.onSettingsUpdated);

    this.applySettings(getDeliverySettings(this.db, this.configDefaults));
    this.schedulePoll(this.cachedSettings.poll_interval);
    this.wake();

    console.log(
      `[hookdash-worker] Started event-driven parallel worker (poll fallback: ${this.pollInterval}ms, concurrency: ${this.cachedSettings.concurrency})`,
    );
  }

  private schedulePoll(intervalMs: number): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
    }
    this.pollInterval = intervalMs;
    this.intervalId = setInterval(() => {
      if (this.isScheduling) return;
      this.isScheduling = true;
      try {
        this.lastTickAt = new Date().toISOString();
        this.applySettings(getDeliverySettings(this.db, this.configDefaults));
        this.dispatchQueue(this.cachedSettings);
      } catch (err) {
        this.recordError(err);
        console.error('[hookdash-worker] Error processing queue:', err);
      } finally {
        this.isScheduling = false;
      }
    }, intervalMs);
  }

  async drain(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  stop(): void {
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
      console.log('[hookdash-worker] Stopped queue worker');
    }
    if (this.ownsRateLimiter) {
      void this.rateLimiter.close();
    }
  }

  private getSelectDueEmptyStmt(): Statement {
    if (!this.selectDueEmptyStmt) {
      this.selectDueEmptyStmt = this.db.prepare(`
        SELECT d.*, e.url as endpoint_url, e.headers as endpoint_headers, e.timeout_ms as endpoint_timeout,
               e.max_retries as endpoint_max_retries,
               e.rate_limit_count as endpoint_rate_limit_count,
               e.rate_limit_window_sec as endpoint_rate_limit_window_sec,
               e.batch_size as endpoint_batch_size,
               e.batch_window_ms as endpoint_batch_window_ms,
               e.transform_script as endpoint_transform_script,
               ev.body as event_body, ev.headers as event_headers,
               ev.event_type as event_type,
               ev.received_at as event_received_at,
               ev.content_type as event_content_type,
               s.name as source_name
        FROM deliveries d
        JOIN endpoints e ON d.endpoint_id = e.id
        JOIN events ev ON d.event_id = ev.id
        JOIN sources s ON ev.source_id = s.id
        WHERE e.active = 1
          AND (
            (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?))
            OR (d.status = 'retrying' AND d.next_retry_at <= ?)
          )
          AND (
            e.circuit_state != 'open'
            OR e.circuit_last_failure_at IS NULL
            OR e.circuit_last_failure_at <= ?
          )
        ORDER BY COALESCE(d.next_retry_at, d.created_at) ASC, d.created_at ASC
        LIMIT ?
      `);
    }
    return this.selectDueEmptyStmt;
  }

  private getUpdateDeliveryStmt(): Statement {
    if (!this.updateDeliveryStmt) {
      this.updateDeliveryStmt = this.db.prepare(`
        UPDATE deliveries
        SET status = ?,
            attempts = ?,
            next_retry_at = ?,
            last_status_code = ?,
            last_response_body = ?,
            last_error = ?,
            completed_at = ?
        WHERE id = ?
      `);
    }
    return this.updateDeliveryStmt;
  }

  private getDeferDeliveryStmt(): Statement {
    if (!this.deferDeliveryStmt) {
      this.deferDeliveryStmt = this.db.prepare(`
        UPDATE deliveries
        SET next_retry_at = ?,
            last_error = ?
        WHERE id = ?
      `);
    }
    return this.deferDeliveryStmt;
  }

  /**
   * Select due deliveries up to available concurrency slots and dispatch them in parallel.
   * Endpoints with batch_size + batch_window_ms group due deliveries into a single HTTP POST.
   */
  dispatchQueue(settings: DeliveryConfig): number {
    const availableSlots = Math.max(0, settings.concurrency - this.inFlightIds.size);
    if (availableSlots === 0) return 0;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const circuitCutoff = new Date(nowMs - settings.circuit_cooldown_ms).toISOString();
    // Over-fetch so batched endpoints waiting on their window don't starve others
    const fetchLimit = Math.min(Math.max(availableSlots * 10, 200), 1000);

    let dueDeliveries: any[];
    if (this.inFlightIds.size === 0) {
      dueDeliveries = this.getSelectDueEmptyStmt().all(
        now,
        now,
        circuitCutoff,
        fetchLimit,
      ) as any[];
    } else {
      const activeIds = [...this.inFlightIds];
      const placeholders = activeIds.map(() => '?').join(', ');
      dueDeliveries = this.db.prepare(`
        SELECT d.*, e.url as endpoint_url, e.headers as endpoint_headers, e.timeout_ms as endpoint_timeout,
               e.max_retries as endpoint_max_retries,
               e.rate_limit_count as endpoint_rate_limit_count,
               e.rate_limit_window_sec as endpoint_rate_limit_window_sec,
               e.batch_size as endpoint_batch_size,
               e.batch_window_ms as endpoint_batch_window_ms,
               e.transform_script as endpoint_transform_script,
               ev.body as event_body, ev.headers as event_headers,
               ev.event_type as event_type,
               ev.received_at as event_received_at,
               ev.content_type as event_content_type,
               s.name as source_name
        FROM deliveries d
        JOIN endpoints e ON d.endpoint_id = e.id
        JOIN events ev ON d.event_id = ev.id
        JOIN sources s ON ev.source_id = s.id
        WHERE e.active = 1
          AND (
            (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?))
            OR (d.status = 'retrying' AND d.next_retry_at <= ?)
          )
          AND (
            e.circuit_state != 'open'
            OR e.circuit_last_failure_at IS NULL
            OR e.circuit_last_failure_at <= ?
          )
          AND d.id NOT IN (${placeholders})
        ORDER BY COALESCE(d.next_retry_at, d.created_at) ASC, d.created_at ASC
        LIMIT ?
      `).all(now, now, circuitCutoff, ...activeIds, fetchLimit) as any[];
    }

    if (dueDeliveries.length === 0) {
      this.waitingBatches.clear();
      return 0;
    }

    // Group batched endpoints together; keep non-batched deliveries standalone
    const batchedByEndpoint = new Map<string, any[]>();
    const singles: any[] = [];
    this.waitingBatches.clear();

    for (const d of dueDeliveries) {
      if (d.endpoint_batch_size >= 2 && d.endpoint_batch_window_ms >= 100) {
        const list = batchedByEndpoint.get(d.endpoint_id);
        if (list) {
          list.push(d);
        } else {
          batchedByEndpoint.set(d.endpoint_id, [d]);
        }
      } else {
        singles.push(d);
      }
    }

    let dispatched = 0;
    let remainingSlots = availableSlots;

    // 1. Dispatch ready batches
    for (const group of batchedByEndpoint.values()) {
      if (remainingSlots <= 0) break;
      const batchSize = group[0].endpoint_batch_size as number;
      const batchWindowMs = group[0].endpoint_batch_window_ms as number;
      const oldestMs = parseSqliteUtcMs(group[0].created_at);
      const ageMs = nowMs - oldestMs;

      if (group.length < batchSize && ageMs < batchWindowMs) {
        const remaining = batchWindowMs - ageMs;
        this.waitingBatches.set(group[0].endpoint_id, {
          endpoint_id: group[0].endpoint_id,
          endpoint_url: group[0].endpoint_url,
          queued: group.length,
          batch_size: batchSize,
          flush_at: new Date(nowMs + remaining).toISOString(),
        });
        this.scheduleBatchFlush(remaining);
        continue;
      }

      const slice = group.slice(0, batchSize);
      const batchKey = `batch:${slice[0].id}`;
      for (const item of slice) {
        this.inFlightIds.add(item.id);
      }
      this.inFlightDetails.set(batchKey, {
        id: batchKey,
        endpoint_id: slice[0].endpoint_id,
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
          console.error(`[hookdash-worker] Batch delivery error for ${slice[0].endpoint_id}:`, err);
        })
        .finally(() => {
          for (const item of slice) {
            this.inFlightIds.delete(item.id);
          }
          this.inFlightDetails.delete(batchKey);
          this.inFlightPromises.delete(task);
          if (shouldRefill) {
            this.wake();
          }
        });

      this.inFlightPromises.add(task);
    }

    // 2. Dispatch individual deliveries up to remaining concurrency slots
    for (const d of singles) {
      if (remainingSlots <= 0) break;
      this.inFlightIds.add(d.id);
      this.inFlightDetails.set(d.id, {
        id: d.id,
        endpoint_id: d.endpoint_id,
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
          console.error(`[hookdash-worker] Delivery error for ${d.id}:`, err);
        })
        .finally(() => {
          this.inFlightIds.delete(d.id);
          this.inFlightDetails.delete(d.id);
          this.inFlightPromises.delete(task);
          if (shouldRefill) {
            this.wake();
          }
        });

      this.inFlightPromises.add(task);
    }

    if (dispatched > 0) {
      this.lastDispatchAt = new Date().toISOString();
      this.lastDispatchCount = dispatched;
    }

    return dispatched;
  }

  private async processBatch(batch: any[], settings: DeliveryConfig): Promise<boolean> {
    const first = batch[0];
    if (!this.circuitBreaker.canDeliver(first.endpoint_id)) {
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
      const deferStmt = this.getDeferDeliveryStmt();
      for (const d of batch) {
        deferStmt.run(nextRetryAt, message, d.id);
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

    const endpointHeaders = first.endpoint_headers ? JSON.parse(first.endpoint_headers) : {};
    const eventsEnvelope: unknown[] = [];
    const deliverableBatch: any[] = [];

    for (const d of batch) {
      let bodyStr: string = d.event_body;
      let eventHeaders: Record<string, string> = d.event_headers ? JSON.parse(d.event_headers) : {};
      delete eventHeaders['connection'];
      delete eventHeaders['host'];
      delete eventHeaders['content-length'];

      if (d.endpoint_transform_script && typeof d.endpoint_transform_script === 'string' && d.endpoint_transform_script.trim().length > 0) {
        try {
          const transformed = applyTransform(d.endpoint_transform_script, {
            body: bodyStr,
            headers: eventHeaders,
            eventType: d.event_type ?? null,
            sourceName: d.source_name ?? '',
          });
          bodyStr = transformed.body;
          eventHeaders = transformed.headers;
        } catch (err) {
          const errorMsg = `Transform error: ${(err as Error).message}`;
          const attempts = d.attempts + 1;
          const completedAt = new Date().toISOString();
          this.getUpdateDeliveryStmt().run('dead', attempts, null, null, '', errorMsg, completedAt, d.id);
          metrics.recordDelivery('dead');
          continue;
        }
      }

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
        received_at: d.event_received_at ?? null,
        headers: eventHeaders,
        payload: payloadVal,
      });
      deliverableBatch.push(d);
    }

    if (eventsEnvelope.length === 0) {
      return true;
    }

    const timeout = first.endpoint_timeout || settings.default_timeout;
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeout);

    let status: Delivery['status'] = 'failed';
    let statusCode: number | null = null;
    let responseBody = '';
    let errorMsg: string | null = null;
    const deliveryStart = performance.now();

    try {
      const response = await fetch(first.endpoint_url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...endpointHeaders,
          'x-hookdash-batch': 'true',
          'x-hookdash-batch-size': String(eventsEnvelope.length),
        },
        body: JSON.stringify({
          batch: true,
          count: eventsEnvelope.length,
          sent_at: new Date().toISOString(),
          events: eventsEnvelope,
        }),
        signal: controller.signal,
      });

      statusCode = response.status;
      responseBody = await response.text();

      if (response.ok) {
        status = 'success';
        this.circuitBreaker.recordSuccess(first.endpoint_id);
      } else {
        status = 'failed';
        this.circuitBreaker.recordFailure(first.endpoint_id);
      }
    } catch (err: any) {
      this.circuitBreaker.recordFailure(first.endpoint_id);
      errorMsg = err.name === 'AbortError' ? `Timeout after ${timeout}ms` : err.message || 'Network error';
    } finally {
      clearTimeout(timerId);
    }

    const durationMs = performance.now() - deliveryStart;
    const completedAt = new Date().toISOString();
    const cappedBody = responseBody.substring(0, 10000);
    const updateStmt = this.getUpdateDeliveryStmt();

    for (const d of deliverableBatch) {
      const attempts = d.attempts + 1;
      let nextStatus: Delivery['status'] = status;
      let nextRetryAt: string | null = null;

      if (status === 'failed') {
        const maxRetries = d.endpoint_max_retries ?? settings.default_max_retries;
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

      updateStmt.run(nextStatus, attempts, nextRetryAt, statusCode, cappedBody, errorMsg, completedAt, d.id);
      metrics.recordDelivery(nextStatus, durationMs);
      deliveryEvents.emit('delivery:update', {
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
      });
    }

    return true;
  }

  private async processDelivery(d: any, settings: DeliveryConfig): Promise<boolean> {
    if (!this.circuitBreaker.canDeliver(d.endpoint_id)) {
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
      this.getDeferDeliveryStmt().run(nextRetryAt, message, d.id);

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
    const endpointHeaders = d.endpoint_headers ? JSON.parse(d.endpoint_headers) : {};
    const eventHeaders = d.event_headers ? JSON.parse(d.event_headers) : {};

    const headers: Record<string, string> = {
      'content-type': d.event_content_type || 'application/json',
      ...eventHeaders,
      ...endpointHeaders,
      'x-hookdash-delivery-id': d.id,
      'x-hookdash-event-id': d.event_id,
      'x-hookdash-attempt': (d.attempts + 1).toString(),
    };

    delete headers['connection'];
    delete headers['host'];
    delete headers['content-length'];

    const timeout = d.endpoint_timeout || settings.default_timeout;
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);

    let outgoingBody: string = d.event_body;
    let outgoingHeaders: Record<string, string> = headers;
    let status: Delivery['status'] = 'failed';
    let statusCode: number | null = null;
    let responseBody = '';
    let errorMsg: string | null = null;
    const deliveryStart = performance.now();

    if (d.endpoint_transform_script && typeof d.endpoint_transform_script === 'string' && d.endpoint_transform_script.trim().length > 0) {
      try {
        const transformed = applyTransform(d.endpoint_transform_script, {
          body: outgoingBody,
          headers: outgoingHeaders,
          eventType: d.event_type ?? null,
          sourceName: d.source_name ?? '',
        });
        outgoingBody = transformed.body;
        outgoingHeaders = transformed.headers;
      } catch (err) {
        errorMsg = `Transform error: ${(err as Error).message}`;
        const attempts = d.attempts + 1;
        const completedAt = new Date().toISOString();
        this.getUpdateDeliveryStmt().run('dead', attempts, null, null, '', errorMsg, completedAt, d.id);
        metrics.recordDelivery('dead');
        deliveryEvents.emit('delivery:update', {
          id: d.id,
          event_id: d.event_id,
          endpoint_id: d.endpoint_id,
          endpoint_url: d.endpoint_url,
          status: 'dead',
          attempts,
          next_retry_at: null,
          last_status_code: null,
          last_error: errorMsg,
          completed_at: completedAt,
        });
        clearTimeout(id);
        return;
      }
    }

    try {
      const response = await fetch(d.endpoint_url, {
        method: 'POST',
        headers: outgoingHeaders,
        body: outgoingBody,
        signal: controller.signal,
      });

      statusCode = response.status;
      responseBody = await response.text();

      if (response.ok) {
        status = 'success';
        this.circuitBreaker.recordSuccess(d.endpoint_id);
      } else {
        status = 'failed';
        this.circuitBreaker.recordFailure(d.endpoint_id);
      }
    } catch (err: any) {
      this.circuitBreaker.recordFailure(d.endpoint_id);
      errorMsg = err.name === 'AbortError' ? `Timeout after ${timeout}ms` : err.message || 'Network error';
    } finally {
      clearTimeout(id);
    }

    const attempts = d.attempts + 1;
    const completedAt = new Date().toISOString();
    let nextRetryAt: string | null = null;

    if (status === 'failed') {
      const maxRetries = d.endpoint_max_retries ?? settings.default_max_retries;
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

    this.getUpdateDeliveryStmt().run(
      status,
      attempts,
      nextRetryAt,
      statusCode,
      responseBody.substring(0, 10000),
      errorMsg,
      completedAt,
      d.id,
    );
    metrics.recordDelivery(status, performance.now() - deliveryStart);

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
  }
}
