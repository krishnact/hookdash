import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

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
  matchedTokenId?: string;
  matchedTokenName?: string;
  reason?: string;
}

const CACHE_TTL_MS = 5_000;

let cachedBySource = new Map<string, CachedTokenEntry[]>();
let cacheLoadedAt = 0;
let cacheHasLoadedOnce = false;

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
}

/**
 * Verify a request's auth token against the tokens linked to `(workspaceSlug, sourceName)`.
 *
 * - If no tokens are linked to the source, access is open (returns allowed=true, required=false).
 * - If one or more tokens are linked, the request must supply a matching active, non-expired token.
 * - If PostgreSQL is temporarily unreachable, falls back to the last-known cache (or fails open
 *   to disk spool if the cache has never loaded so valid events are not lost during a boot outage).
 */
export async function verifySourceAuthToken(
  db: Pool | undefined,
  sourceName: string,
  headers: Record<string, string>,
  workspaceSlug = 'default',
): Promise<AuthTokenVerifyResult> {
  if (!db) {
    return { allowed: true, required: false };
  }

  const now = Date.now();
  if (!cacheHasLoadedOnce || now - cacheLoadedAt > CACHE_TTL_MS) {
    try {
      await refreshCache(db);
    } catch {
      if (!cacheHasLoadedOnce) {
        // DB unavailable on cold start: preserve zero-loss ingestion by allowing into spool
        return { allowed: true, required: false };
      }
      // Otherwise keep using the last-known cache
    }
  }

  const normalizedWs = (workspaceSlug || 'default').trim().toLowerCase();
  const linked = cachedBySource.get(`${normalizedWs}/${sourceName}`);
  if (!linked || linked.length === 0) {
    return { allowed: true, required: false };
  }

  const provided = extractSourceAuthToken(headers);
  if (!provided) {
    return {
      allowed: false,
      required: true,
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
      return { allowed: false, required: true, reason: 'Auth token has been disabled/revoked.' };
    }
    if (expiredMatch) {
      return { allowed: false, required: true, reason: 'Auth token has expired.' };
    }
    return { allowed: false, required: true, reason: 'Invalid auth token for this source.' };
  }

  // Non-blocking usage timestamp update
  void db
    .query('UPDATE auth_tokens SET last_used_at = NOW() WHERE id = $1', [matched.id])
    .catch(() => {});

  return {
    allowed: true,
    required: true,
    matchedTokenId: matched.id,
    matchedTokenName: matched.name,
  };
}
