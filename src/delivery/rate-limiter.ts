import { Redis } from 'ioredis';
import {
  RateLimiterMemory,
  RateLimiterRedis,
  RateLimiterRes,
  type RateLimiterAbstract,
} from 'rate-limiter-flexible';
import type { RedisConfig } from '../types/index.js';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface RateLimiterStatus {
  backend: 'redis' | 'memory';
  redis_configured: boolean;
  redis_connected: boolean;
  key_prefix: string;
}

/**
 * Per-endpoint rate limiter backed by Redis (via ioredis + rate-limiter-flexible).
 * Automatically falls back to in-memory limiting via insuranceLimiter when Redis
 * is unavailable, or directly uses RateLimiterMemory when redis.url is not set.
 */
export class EndpointRateLimiter {
  private redis: Redis | null = null;
  private redisConfigured: boolean;
  private redisConnected = false;
  private keyPrefix: string;
  private limiters = new Map<string, RateLimiterAbstract>();

  constructor(config: Partial<RedisConfig> = {}) {
    this.keyPrefix = config.key_prefix || 'hookrelay:rl';
    const redisUrl = config.url?.trim();
    this.redisConfigured = Boolean(redisUrl);

    if (redisUrl) {
      this.redis = new Redis(redisUrl, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        retryStrategy: (times) => Math.min(times * 500, 10000),
      });

      this.redis.on('ready', () => {
        this.redisConnected = true;
        console.log(`[hookrelay-ratelimit] Connected to Redis (${this.keyPrefix})`);
      });

      this.redis.on('close', () => {
        this.redisConnected = false;
      });

      this.redis.on('error', (err) => {
        this.redisConnected = false;
        console.warn(`[hookrelay-ratelimit] Redis error (falling back to in-memory): ${err.message}`);
      });
    } else {
      console.log('[hookrelay-ratelimit] REDIS_URL not set; using in-memory rate limiter');
    }
  }

  getStatus(): RateLimiterStatus {
    return {
      backend: this.redisConfigured && this.redisConnected ? 'redis' : 'memory',
      redis_configured: this.redisConfigured,
      redis_connected: this.redisConnected,
      key_prefix: this.keyPrefix,
    };
  }

  private getLimiter(count: number, windowSec: number): RateLimiterAbstract {
    const cacheKey = `${count}:${windowSec}`;
    const cached = this.limiters.get(cacheKey);
    if (cached) return cached;

    const memoryLimiter = new RateLimiterMemory({
      keyPrefix: this.keyPrefix,
      points: count,
      duration: windowSec,
    });

    if (this.redis) {
      const redisLimiter = new RateLimiterRedis({
        storeClient: this.redis,
        keyPrefix: this.keyPrefix,
        points: count,
        duration: windowSec,
        insuranceLimiter: memoryLimiter,
      });
      this.limiters.set(cacheKey, redisLimiter);
      return redisLimiter;
    }

    this.limiters.set(cacheKey, memoryLimiter);
    return memoryLimiter;
  }

  /**
   * Attempt to consume 1 delivery slot for the given endpoint.
   * When either count or windowSec is null/undefined, no limit is applied.
   */
  async consume(
    endpointId: string,
    count: number | null | undefined,
    windowSec: number | null | undefined,
  ): Promise<RateLimitResult> {
    if (!count || !windowSec || count < 1 || windowSec < 1) {
      return { allowed: true, retryAfterMs: 0 };
    }

    const limiter = this.getLimiter(count, windowSec);
    // Include count & windowSec in key so policy updates take effect immediately
    const key = `${endpointId}:${count}:${windowSec}`;

    try {
      await limiter.consume(key, 1);
      return { allowed: true, retryAfterMs: 0 };
    } catch (rej: unknown) {
      if (
        rej instanceof RateLimiterRes ||
        (typeof rej === 'object' && rej !== null && 'msBeforeNext' in rej)
      ) {
        const msBeforeNext = Number((rej as { msBeforeNext: number }).msBeforeNext);
        return {
          allowed: false,
          retryAfterMs:
            Number.isFinite(msBeforeNext) && msBeforeNext > 0
              ? Math.ceil(msBeforeNext)
              : windowSec * 1000,
        };
      }

      console.warn('[hookrelay-ratelimit] Unexpected limiter error; allowing delivery:', rej);
      return { allowed: true, retryAfterMs: 0 };
    }
  }

  async close(): Promise<void> {
    if (this.redis) {
      const client = this.redis;
      this.redis = null;
      this.redisConnected = false;
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }
  }
}
