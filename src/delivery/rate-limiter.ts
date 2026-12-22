import {
  RateLimiterRedis,
  RateLimiterRes,
  type RateLimiterAbstract,
} from 'rate-limiter-flexible';
import type { RedisConfig } from '../types/index.js';
import { getRedis, isRedisConnected } from '../redis.js';

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

export interface RateLimiterStatus {
  backend: 'redis';
  redis_configured: boolean;
  redis_connected: boolean;
  key_prefix: string;
}

/**
 * Per-endpoint rate limiter backed by Redis.
 * Redis is required; limiter state is not kept in process memory.
 */
export class EndpointRateLimiter {
  private keyPrefix: string;
  private limiters = new Map<string, RateLimiterAbstract>();

  constructor(config: Partial<RedisConfig> = {}) {
    this.keyPrefix = config.key_prefix || 'hookrelay:rl';
  }

  getStatus(): RateLimiterStatus {
    return {
      backend: 'redis',
      redis_configured: true,
      redis_connected: isRedisConnected(),
      key_prefix: this.keyPrefix,
    };
  }

  private getLimiter(count: number, windowSec: number): RateLimiterAbstract {
    const cacheKey = `${count}:${windowSec}`;
    const cached = this.limiters.get(cacheKey);
    if (cached) return cached;

    const redisLimiter = new RateLimiterRedis({
      storeClient: getRedis(),
      keyPrefix: this.keyPrefix,
      points: count,
      duration: windowSec,
    });
    this.limiters.set(cacheKey, redisLimiter);
    return redisLimiter;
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

      console.warn('[hookrelay-ratelimit] Redis limiter error; deferring delivery:', rej);
      return { allowed: false, retryAfterMs: windowSec * 1000 };
    }
  }

  async close(): Promise<void> {
    this.limiters.clear();
  }
}
