import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface AuthConfig {
  username: string;
  password: string;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

/**
 * Load Web UI authentication settings from environment variables.
 * Returns null when neither variable is set (auth disabled).
 * Throws if only one of HOOKDASH_USERNAME / HOOKDASH_PASSWORD is set.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig | null {
  const rawUsername = env.HOOKDASH_USERNAME ?? '';
  const username = rawUsername.trim();
  const password = env.HOOKDASH_PASSWORD ?? '';

  if (!username && !password) {
    return null;
  }

  if (!username || !password) {
    throw new Error(
      'Both HOOKDASH_USERNAME and HOOKDASH_PASSWORD must be set to enable Web UI authentication.',
    );
  }

  return { username, password };
}

/**
 * Validate an HTTP Authorization header against configured Basic Auth credentials.
 */
export function verifyBasicAuth(header: string | undefined, auth: AuthConfig): boolean {
  if (!header) {
    return false;
  }

  const match = /^Basic\s+(\S+)$/i.exec(header.trim());
  if (!match) {
    return false;
  }

  let decoded: string;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return false;
  }

  const sepIndex = decoded.indexOf(':');
  if (sepIndex === -1) {
    return false;
  }

  const providedUser = decoded.slice(0, sepIndex);
  const providedPass = decoded.slice(sepIndex + 1);

  const userMatch = safeEqual(providedUser, auth.username);
  const passMatch = safeEqual(providedPass, auth.password);
  return userMatch && passMatch;
}

/**
 * Determine whether a request should bypass Web UI authentication.
 * Webhook ingestion, health checks, and CORS preflight requests remain open.
 */
export function isPublicRoute(method: string, routeUrl: string | undefined): boolean {
  if (method === 'OPTIONS') {
    return true;
  }
  if (routeUrl === '/webhook/:source' && method === 'POST') {
    return true;
  }
  if (
    (routeUrl === '/api/health' || routeUrl === '/healthz' || routeUrl === '/readyz') &&
    (method === 'GET' || method === 'HEAD')
  ) {
    return true;
  }
  if (
    routeUrl === '/metrics' &&
    (method === 'GET' || method === 'HEAD') &&
    process.env.HOOKDASH_METRICS_PUBLIC === 'true'
  ) {
    return true;
  }
  return false;
}

/**
 * Create a Fastify onRequest hook that enforces HTTP Basic Auth.
 */
export function createAuthHook(auth: AuthConfig) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (isPublicRoute(request.method, request.routeOptions?.url)) {
      return;
    }

    if (verifyBasicAuth(request.headers.authorization, auth)) {
      return;
    }

    reply.header('WWW-Authenticate', 'Basic realm="hookdash", charset="UTF-8"');
    await reply.status(401).send({ error: 'Authentication required' });
  };
}
