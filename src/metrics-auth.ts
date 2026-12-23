import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getLiveRuntimeLimits } from './runtime-limits.js';

export const METRICS_API_KEY_ENV = 'HOOKRELAY_METRICS_API_KEY';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

/**
 * Dedicated Prometheus scrape key. Independent of dashboard admin credentials.
 */
export function loadMetricsApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[METRICS_API_KEY_ENV]?.trim() ?? '';
  return raw.length > 0 ? raw : null;
}

export function extractMetricsApiKey(request: FastifyRequest): string | null {
  const headerKey = request.headers['x-api-key'] ?? request.headers['x-hookrelay-metrics-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }

  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  return null;
}

/**
 * Authorize GET/HEAD /metrics.
 * Dashboard sessions and admin Basic Auth are not accepted.
 * Returns true when the request may proceed.
 */
export async function authorizeMetricsRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (getLiveRuntimeLimits().metrics_public) {
    return true;
  }

  const expected = loadMetricsApiKey();
  if (!expected) {
    await reply.status(401).send({
      error: `Metrics API key is not configured. Set ${METRICS_API_KEY_ENV}.`,
    });
    return false;
  }

  const provided = extractMetricsApiKey(request);
  if (!provided || !safeEqual(provided, expected)) {
    await reply.status(401).send({ error: 'Invalid or missing metrics API key.' });
    return false;
  }

  return true;
}
