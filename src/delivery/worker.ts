import { EventEmitter } from 'node:events';
import type { Database } from 'better-sqlite3';
import type { HookdashConfig, Delivery, DeliveryConfig } from '../types/index.js';
import { getDatabase } from '../db/connection.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { getNextRetryDelay, shouldRetry } from './retry.js';
import { getDeliverySettings } from './settings.js';
import { EndpointRateLimiter } from './rate-limiter.js';

export const deliveryEvents = new EventEmitter();

export class DeliveryWorker {
  private db: Database;
  private configDefaults: DeliveryConfig;
  private intervalId: NodeJS.Timeout | null = null;
  private pollInterval: number;
  private circuitBreaker: CircuitBreaker;
  private rateLimiter: EndpointRateLimiter;
  private ownsRateLimiter: boolean;
  private inFlightIds = new Set<string>();
  private inFlightPromises = new Set<Promise<void>>();
  private isScheduling = false;

  constructor(config: HookdashConfig, rateLimiter?: EndpointRateLimiter) {
    this.db = getDatabase(config);
    this.configDefaults = config.delivery;
    const settings = getDeliverySettings(this.db, this.configDefaults);
    this.pollInterval = settings.poll_interval;
    this.circuitBreaker = new CircuitBreaker(this.db, {
      failureThreshold: settings.circuit_failure_threshold,
      cooldownMs: settings.circuit_cooldown_ms,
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

  start(): void {
    if (this.intervalId) return;

    this.schedulePoll(this.pollInterval);
    const settings = getDeliverySettings(this.db, this.configDefaults);
    console.log(
      `[hookdash-worker] Started parallel queue worker (poll: ${this.pollInterval}ms, concurrency: ${settings.concurrency})`,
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
        const settings = getDeliverySettings(this.db, this.configDefaults);
        this.circuitBreaker.configure({
          failureThreshold: settings.circuit_failure_threshold,
          cooldownMs: settings.circuit_cooldown_ms,
        });
        if (settings.poll_interval !== this.pollInterval) {
          this.schedulePoll(settings.poll_interval);
          console.log(`[hookdash-worker] Updated poll interval to ${settings.poll_interval}ms`);
        }
        this.dispatchQueue(settings);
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
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[hookdash-worker] Stopped queue worker');
    }
    if (this.ownsRateLimiter) {
      void this.rateLimiter.close();
    }
  }

  /**
   * Select due deliveries up to available concurrency slots and dispatch them in parallel.
   * Slow endpoints only occupy their own slot(s) and do not block other deliveries.
   */
  dispatchQueue(settings: DeliveryConfig): number {
    const availableSlots = Math.max(0, settings.concurrency - this.inFlightIds.size);
    if (availableSlots === 0) return 0;

    const now = new Date().toISOString();
    const activeIds = [...this.inFlightIds];
    const exclusionClause =
      activeIds.length > 0
        ? `AND d.id NOT IN (${activeIds.map(() => '?').join(', ')})`
        : '';

    // Select pending and retrying deliveries that are due (respecting rate-limit deferrals)
    const dueDeliveries = this.db.prepare(`
      SELECT d.*, e.url as endpoint_url, e.headers as endpoint_headers, e.timeout_ms as endpoint_timeout,
             e.max_retries as endpoint_max_retries,
             e.rate_limit_count as endpoint_rate_limit_count,
             e.rate_limit_window_sec as endpoint_rate_limit_window_sec,
             ev.body as event_body, ev.headers as event_headers,
             ev.content_type as event_content_type
      FROM deliveries d
      JOIN endpoints e ON d.endpoint_id = e.id
      JOIN events ev ON d.event_id = ev.id
      WHERE (
        (d.status = 'pending' AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?))
        OR (d.status = 'retrying' AND d.next_retry_at <= ?)
      )
      ${exclusionClause}
      ORDER BY COALESCE(d.next_retry_at, d.created_at) ASC, d.created_at ASC
      LIMIT ?
    `).all(now, now, ...activeIds, availableSlots) as any[];

    if (dueDeliveries.length === 0) return 0;

    let dispatched = 0;
    for (const d of dueDeliveries) {
      // Reserve slot synchronously so no other poll tick picks up the same delivery
      this.inFlightIds.add(d.id);
      dispatched++;

      const task = this.processDelivery(d, settings)
        .catch((err) => {
          console.error(`[hookdash-worker] Delivery error for ${d.id}:`, err);
        })
        .finally(() => {
          this.inFlightIds.delete(d.id);
          this.inFlightPromises.delete(task);
        });

      this.inFlightPromises.add(task);
    }

    return dispatched;
  }

  private async processDelivery(d: any, settings: DeliveryConfig): Promise<void> {
    // 1. Check Circuit Breaker before consuming a rate-limit token
    if (!this.circuitBreaker.canDeliver(d.endpoint_id)) {
      return;
    }

    // 2. Check per-endpoint rate limit (Redis-backed with in-memory fallback)
    const limitResult = await this.rateLimiter.consume(
      d.endpoint_id,
      d.endpoint_rate_limit_count,
      d.endpoint_rate_limit_window_sec,
    );

    if (!limitResult.allowed) {
      const nextRetryAt = new Date(Date.now() + limitResult.retryAfterMs).toISOString();
      const message = `Rate limited (${d.endpoint_rate_limit_count} per ${d.endpoint_rate_limit_window_sec}s); deferred`;
      this.db.prepare(`
        UPDATE deliveries
        SET next_retry_at = ?,
            last_error = ?
        WHERE id = ?
      `).run(nextRetryAt, message, d.id);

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
      return;
    }

    await this.deliver(d, settings);
  }

  private async deliver(d: any, settings: DeliveryConfig): Promise<void> {
    const endpointHeaders = d.endpoint_headers ? JSON.parse(d.endpoint_headers) : {};
    const eventHeaders = d.event_headers ? JSON.parse(d.event_headers) : {};

    // Build headers to send
    const headers = {
      'content-type': d.event_content_type || 'application/json',
      ...eventHeaders,
      ...endpointHeaders,
      'x-hookdash-delivery-id': d.id,
      'x-hookdash-event-id': d.event_id,
      'x-hookdash-attempt': (d.attempts + 1).toString(),
    };

    // Remove hop-by-hop or signature verification headers that don't apply,
    // but keep custom signing headers if needed.
    delete headers['connection'];
    delete headers['host'];
    delete headers['content-length'];

    const timeout = d.endpoint_timeout || settings.default_timeout;
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);

    const startTime = Date.now();
    let status: Delivery['status'] = 'failed';
    let statusCode: number | null = null;
    let responseBody = '';
    let errorMsg: string | null = null;

    try {
      const response = await fetch(d.endpoint_url, {
        method: 'POST',
        headers,
        body: d.event_body,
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

    // Update database
    this.db.prepare(`
      UPDATE deliveries
      SET status = ?,
          attempts = ?,
          next_retry_at = ?,
          last_status_code = ?,
          last_response_body = ?,
          last_error = ?,
          completed_at = ?
      WHERE id = ?
    `).run(
      status,
      attempts,
      nextRetryAt,
      statusCode,
      responseBody.substring(0, 10000), // Cap payload response length
      errorMsg,
      completedAt,
      d.id
    );

    // Emit event for real-time dashboard updates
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
