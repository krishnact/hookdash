import { Redis } from 'ioredis';
import type { RedisConfig } from './types/index.js';

let client: Redis | null = null;
let connected = false;
let keyPrefix = 'hookrelay';

export function redisKeyPrefix(): string {
  return keyPrefix;
}

export function isRedisConnected(): boolean {
  return connected;
}

export function getRedis(): Redis {
  if (!client) {
    throw new Error('Redis has not been initialized. Call initRedis(config) first.');
  }
  return client;
}

export function tryGetRedis(): Redis | null {
  return client;
}

/**
 * Connect to Redis. Redis is required: rate limits, routing cache, and
 * shared worker state all live there so API/worker processes stay small.
 */
export async function initRedis(config: Partial<RedisConfig> = {}): Promise<Redis> {
  const url = config.url?.trim();
  if (!url) {
    throw new Error('REDIS_URL is required. Set redis.url in config or the REDIS_URL environment variable.');
  }

  keyPrefix = (config.key_prefix || 'hookrelay:rl').replace(/:rl$/, '') || 'hookrelay';

  if (client) {
    return client;
  }

  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 200, 5000),
    lazyConnect: true,
  });

  redis.on('ready', () => {
    connected = true;
  });
  redis.on('close', () => {
    connected = false;
  });
  redis.on('error', (err) => {
    connected = false;
    console.warn(`[hookrelay-redis] ${err.message}`);
  });

  await redis.connect();
  await redis.ping();
  client = redis;
  connected = true;
  const safeDisplay = url.replace(/:\/\/([^:]+):[^@]+@/, '://$1:***@');
  console.log(`[hookrelay] Redis ready (${safeDisplay})`);
  return redis;
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const active = client;
  client = null;
  connected = false;
  try {
    await active.quit();
  } catch {
    active.disconnect();
  }
}
