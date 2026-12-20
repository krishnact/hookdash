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

export class DeliveryWorker {
  private db: Database;
  private configDefaults: DeliveryConfig;
  private cachedSettings: DeliveryConfig;
  private intervalId: NodeJS.Timeout | null = null;
  private immediateScheduled = false;
  private immediateId: NodeJS.Immediate | null = null;
  private isStarted = false;
  private pollInterval: number;
  private circuitBreaker: CircuitBreaker;
  private rateLimiter: EndpointRateLimiter;
  private ownsRateLimiter: boolean;
  private inFlightIds = new Set<string>();
  private inFlightPromises = new Set<Promise<void>>();
  private isScheduling = false;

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

  /**
   * Wake the worker to dispatch newly queued or freed-slot deliveries immediately
   * (coalesced onto the next event-loop turn).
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
        this.dispatchQueue(this.cachedSettings);
      } catch (err) {
        console.error('[hookdash-worker] Error processing queue:', err);
      } finally {
        this.isScheduling = false;
      }
    });
  }

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;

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
        // Periodic fallback sync picks up retries, rate-limit expirations, and half-open probes
        this.applySettings(getDeliverySettings(this.db, this.configDefaults));
        this.dispatchQueue(this.cachedSettings);
      } catch (err) {
        console.error('[hookdash-worker] Error processing queue:', err);
      } finally {
        this.isScheduling = false;
      }
    }, intervalMs);
  }

  /**
   * Wait for all currently in-flight deliveries to finish.
   */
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
               e.transform_script as endpoint_transform_script,
               ev.body as event_body, ev.headers as event_headers,
               ev.event_type as event_type,
               ev.content_type as event_content_type,
               s.name as source_name
        FROM deliveries d
        JOIN endpoints e ON d.endpoint_id = e.id
        JOIN events ev ON d.event_id = ev.id
        JOIN sources s ON ev.source_id = s.id
        WHERE (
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
   * Excludes in-flight delivery IDs and endpoints whose circuit breaker is open in cooldown.
   */
  dispatchQueue(settings: DeliveryConfig): number {
    const availableSlots = Math.max(0, settings.concurrency - this.inFlightIds.size);
    if (availableSlots === 0) return 0;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const circuitCutoff = new Date(nowMs - settings.circuit_cooldown_ms).toISOString();

    let dueDeliveries: any[];
    if (this.inFlightIds.size === 0) {
      dueDeliveries = this.getSelectDueEmptyStmt().all(
        now,
        now,
        circuitCutoff,
        availableSlots,
      ) as any[];
    } else {
      const activeIds = [...this.inFlightIds];
      const placeholders = activeIds.map(() => '?').join(', ');
      dueDeliveries = this.db.prepare(`
        SELECT d.*, e.url as endpoint_url, e.headers as endpoint_headers, e.timeout_ms as endpoint_timeout,
               e.max_retries as endpoint_max_retries,
               e.rate_limit_count as endpoint_rate_limit_count,
               e.rate_limit_window_sec as endpoint_rate_limit_window_sec,
               e.transform_script as endpoint_transform_script,
               ev.body as event_body, ev.headers as event_headers,
               ev.event_type as event_type,
               ev.content_type as event_content_type,
               s.name as source_name
        FROM deliveries d
        JOIN endpoints e ON d.endpoint_id = e.id
        JOIN events ev ON d.event_id = ev.id
        JOIN sources s ON ev.source_id = s.id
        WHERE (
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
      `).all(now, now, circuitCutoff, ...activeIds, availableSlots) as any[];
    }

    if (dueDeliveries.length === 0) return 0;

    let dispatched = 0;
    for (const d of dueDeliveries) {
      // Reserve slot synchronously so no other wake/tick picks up the same delivery
      this.inFlightIds.add(d.id);
      dispatched++;

      let shouldRefill = false;
      const task = this.processDelivery(d, settings)
        .then((didWork) => {
          shouldRefill = didWork;
        })
        .catch((err) => {
          console.error(`[hookdash-worker] Delivery error for ${d.id}:`, err);
        })
        .finally(() => {
          this.inFlightIds.delete(d.id);
          this.inFlightPromises.delete(task);
          // Immediately refill the freed slot if the delivery completed or was deferred
          if (shouldRefill) {
            this.wake();
          }
        });

      this.inFlightPromises.add(task);
    }

    return dispatched;
  }

  private async processDelivery(d: any, settings: DeliveryConfig): Promise<boolean> {
    // 1. Check Circuit Breaker before consuming a rate-limit token
    if (!this.circuitBreaker.canDeliver(d.endpoint_id)) {
      return false;
    }

    // 2. Check per-endpoint rate limit (Redis-backed with in-memory fallback)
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
      // Allow refilling this slot immediately with another endpoint's delivery
      return true;
    }

    await this.deliver(d, settings);
    return true;
  }

  private async deliver(d: any, settings: DeliveryConfig): Promise<void> {
    const endpointHeaders = d.endpoint_headers ? JSON.parse(d.endpoint_headers) : {};
    const eventHeaders = d.event_headers ? JSON.parse(d.event_headers) : {};

    // Build headers to send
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
      if (err.name === 'AbortError') {
        errorMsg = `Timeout after ${timeout}ms`;
      } else {
        errorMsg = err.message || 'Network error';
      }
    } finally {
      clearTimeout(id);
    }

    const attempts = d.attempts + 1;
    const completedAt = new Date().toISOString();
    let nextRetryAt: string | null = null;

    if (status === 'failed') {
      const maxRetries = d.endpoint_max_retries ?? settings.default_max_retries;
      const shouldRetryRequest = shouldRetry(statusCode ?? -1);

      if (attempts < maxRetries && shouldRetryRequest) {
        status = 'retrying';
        const delay = getNextRetryDelay(attempts, {
          baseDelayMs: settings.retry_base_delay_ms,
          maxDelayMs: settings.retry_max_delay_ms,
          jitterFactor: settings.retry_jitter_factor,
          backoffMultiplier: settings.retry_backoff_multiplier,
        });
        nextRetryAt = new Date(Date.now() + delay).toISOString();
      } else {
        status = 'dead'; // Move to DLQ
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
