import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

export type SourceAuthPolicyState = 'public' | 'protected' | 'unavailable';

export interface CachedTokenEntry {
  id: string;
  name: string;
  token_hash: string;
  active: boolean;
  expires_at: string | null;
}

export interface AuthTokenVerifyResult {
  allowed: boolean;
  required: boolean;
  policy: SourceAuthPolicyState;
  httpStatus: 200 | 401 | 503;
  matchedTokenId?: string;
  matchedTokenName?: string;
  reason?: string;
}

export interface AuthPolicyHealth {
  loaded: boolean;
  updated_at: string | null;
  age_ms: number | null;
  max_age_ms: number;
  stale: boolean;
  protected_source_count: number;
  last_error: string | null;
}

const CACHE_TTL_MS = 5_000;
export const DEFAULT_AUTH_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

export function getAuthSnapshotMaxAgeMs(): number {
  const raw = process.env.AUTH_SNAPSHOT_MAX_AGE_MS;
  if (!raw) return DEFAULT_AUTH_SNAPSHOT_MAX_AGE_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AUTH_SNAPSHOT_MAX_AGE_MS;
}

let cachedBySource = new Map<string, CachedTokenEntry[]>();
let cacheLoadedAt = 0;
let cacheHasLoadedOnce = false;
let cacheLastError: string | null = null;

export function hashAuthToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateAuthToken(): { plaintext: string; hash: string; prefix: string } {
  const plaintext = `hdt_${randomBytes(24).toString('hex')}`;
  return {
    plaintext,
    hash: hashAuthToken(plaintext),
    prefix: plaintext.slice(0, 12),
  };
}

export function getTokenPrefix(token: string): string {
  return token.slice(0, Math.min(12, token.length));
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Extract an inbound source auth token from standard HTTP headers:
 * - Authorization: Bearer <token>
 * - X-API-Key: <token>
 * - X-HookRelay-Token: <token>
 */
export function extractSourceAuthToken(headers: Record<string, string>): string | null {
  const authHeader = headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (bearer) return bearer[1];
  }

  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return apiKey.trim();
  }

  const customToken = headers['x-hookrelay-token'];
  if (typeof customToken === 'string' && customToken.trim().length > 0) {
    return customToken.trim();
  }

  return null;
}

export function invalidateAuthTokenCache(): void {
  cacheLoadedAt = 0;
}

export function resetAuthTokenCacheForTests(): void {
  cachedBySource = new Map();
  cacheLoadedAt = 0;
  cacheHasLoadedOnce = false;
  cacheLastError = null;
}

export function getEmbeddedAuthPolicyHealth(maxAgeMs = getAuthSnapshotMaxAgeMs()): AuthPolicyHealth {
  const ageMs = cacheHasLoadedOnce ? Math.max(0, Date.now() - cacheLoadedAt) : null;
  return {
    loaded: cacheHasLoadedOnce,
    updated_at: cacheHasLoadedOnce ? new Date(cacheLoadedAt).toISOString() : null,
    age_ms: ageMs,
    max_age_ms: maxAgeMs,
    stale: !cacheHasLoadedOnce || (ageMs !== null && ageMs > maxAgeMs),
    protected_source_count: cachedBySource.size,
    last_error: cacheLastError,
  };
}

async function refreshCache(db: Pool): Promise<void> {
  const res = await db.query<{
    workspace_slug: string;
    source_name: string;
    token_id: string;
    token_name: string;
    token_hash: string;
    active: number;
    expires_at: Date | string | null;
  }>(
    `SELECT COALESCE(w.slug, 'default') AS workspace_slug,
            s.name AS source_name,
            t.id AS token_id,
            t.name AS token_name,
            t.token_hash,
            t.active,
            t.expires_at
     FROM source_auth_tokens sat
     JOIN sources s ON sat.source_id = s.id
     LEFT JOIN workspaces w ON s.workspace_id = w.id
     JOIN auth_tokens t ON sat.token_id = t.id`,
  );

  const next = new Map<string, CachedTokenEntry[]>();
  for (const row of res.rows) {
    const wsSlug = (row.workspace_slug || 'default').trim().toLowerCase();
    const key = `${wsSlug}/${row.source_name}`;
    const entry: CachedTokenEntry = {
      id: row.token_id,
      name: row.token_name,
      token_hash: row.token_hash,
      active: Number(row.active) === 1,
      expires_at:
        row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at ?? null,
    };
    const list = next.get(key);
    if (list) list.push(entry);
    else next.set(key, [entry]);
  }

  cachedBySource = next;
  cacheLoadedAt = Date.now();
  cacheHasLoadedOnce = true;
  cacheLastError = null;
}

/**
 * Verify a request's auth token against the tokens linked to `(workspaceSlug, sourceName)`.
 *
 * Consistent outage policy (matches `SourceTokenCache` in isolated `ingest`):
 * - `policy: 'public'`    → explicitly open source (200 allowed).
 * - `policy: 'protected'` → token required (200 allowed or 401 unauthorized).
 * - `policy: 'unavailable'` → cold start with DB down, or snapshot exceeded
 *   `AUTH_SNAPSHOT_MAX_AGE_MS` while DB is unreachable → returns retryable 503
 *   instead of silently failing open.
 */
export async function verifySourceAuthToken(
  db: Pool | undefined,
  sourceName: string,
  headers: Record<string, string>,
  workspaceSlug = 'default',
  options: { maxAgeMs?: number } = {},
): Promise<AuthTokenVerifyResult> {
  if (!db) {
    return { allowed: true, required: false, policy: 'public', httpStatus: 200 };
  }

  const maxAgeMs = options.maxAgeMs ?? getAuthSnapshotMaxAgeMs();
  const now = Date.now();
  if (!cacheHasLoadedOnce || now - cacheLoadedAt > Math.min(CACHE_TTL_MS, maxAgeMs)) {
    try {
      await refreshCache(db);
    } catch (err) {
      cacheLastError = err instanceof Error ? err.message : 'Database unavailable';
      if (!cacheHasLoadedOnce || now - cacheLoadedAt > maxAgeMs) {
        return {
          allowed: false,
          required: false,
          policy: 'unavailable',
          httpStatus: 503,
          reason: 'Source authorization policy is temporarily unavailable; please retry.',
        };
      }
      // Within max snapshot age: continue serving last verified policy
    }
  }

  const normalizedWs = (workspaceSlug || 'default').trim().toLowerCase();
  const linked = cachedBySource.get(`${normalizedWs}/${sourceName}`);
  if (!linked || linked.length === 0) {
    if (cacheLastError) {
      // Unknown/unlisted source during a degraded DB state -> fail closed (retryable 503)
      return {
        allowed: false,
        required: false,
        policy: 'unavailable',
        httpStatus: 503,
        reason: 'Source authorization policy could not be verified while database is degraded; please retry.',
      };
    }
    return { allowed: true, required: false, policy: 'public', httpStatus: 200 };
  }

  const provided = extractSourceAuthToken(headers);
  if (!provided) {
    return {
      allowed: false,
      required: true,
      policy: 'protected',
      httpStatus: 401,
      reason: 'Missing auth token. Pass Authorization: Bearer <token>, X-API-Key, or X-HookRelay-Token.',
    };
  }

  const providedHash = hashAuthToken(provided);
  let matched: CachedTokenEntry | null = null;
  let expiredMatch = false;
  let revokedMatch = false;

  for (const entry of linked) {
    if (constantTimeHexEqual(providedHash, entry.token_hash)) {
      if (!entry.active) {
        revokedMatch = true;
        continue;
      }
      if (entry.expires_at && Date.parse(entry.expires_at) <= now) {
        expiredMatch = true;
        continue;
      }
      matched = entry;
      break;
    }
  }

  if (!matched) {
    if (revokedMatch) {
      return {
        allowed: false,
        required: true,
        policy: 'protected',
        httpStatus: 401,
        reason: 'Auth token has been disabled/revoked.',
      };
    }
    if (expiredMatch) {
      return {
        allowed: false,
        required: true,
        policy: 'protected',
        httpStatus: 401,
        reason: 'Auth token has expired.',
      };
    }
    return {
      allowed: false,
      required: true,
      policy: 'protected',
      httpStatus: 401,
      reason: 'Invalid auth token for this source.',
    };
  }

  // Non-blocking usage timestamp update
  void db
    .query('UPDATE auth_tokens SET last_used_at = NOW() WHERE id = $1', [matched.id])
    .catch(() => {});

  return {
    allowed: true,
    required: true,
    policy: 'protected',
    httpStatus: 200,
    matchedTokenId: matched.id,
    matchedTokenName: matched.name,
  };
}
