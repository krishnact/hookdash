import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import {
  extractSourceAuthToken,
  getAuthSnapshotMaxAgeMs,
  type AuthPolicyHealth,
  type SourceAuthPolicyState,
} from '../auth-tokens.js';

interface CachedTokenEntry {
  token_hash: string;
  expires_at: string | null;
}

interface AuthSnapshot {
  version: 2;
  updated_at: string;
  /** Map of "<workspace>/<source>" -> active token hashes (explicit [] = public source). */
  sources: Record<string, CachedTokenEntry[]>;
  /** Explicit list of known sources loaded from PostgreSQL (distinguishes public vs unknown). */
  known_sources?: string[];
}

export interface TokenCacheVerifyResult {
  allowed: boolean;
  policy: SourceAuthPolicyState;
  httpStatus: 200 | 401 | 503;
  reason?: string;
}

/**
 * PG-outage-resilient read-through cache of source auth token hashes (SHA-256 only).
 * Persists atomically (write + fsync + rename, mode 0600) so the isolated `ingest` process
 * enforces a single consistent authorization policy across healthy and degraded operation:
 *
 * - `policy: 'public'`      -> known source with zero active tokens (200 allowed).
 * - `policy: 'protected'`   -> constant-time SHA-256 check (200 allowed or 401 unauthorized).
 * - `policy: 'unavailable'` -> snapshot never loaded, exceeded maxAgeMs, or unknown source
 *                              while PostgreSQL is unreachable (503 retryable, never fails open).
 */
export class SourceTokenCache {
  private readonly snapshotPath: string;
  private readonly maxAgeMs: number;
  private snapshot: AuthSnapshot = { version: 2, updated_at: '', sources: {} };
  private hasLoaded = false;
  private lastError: string | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private db: Pool;
  private refreshIntervalMs: number;

  constructor(
    db: Pool,
    walDir: string,
    refreshIntervalMs = 10_000,
    options: { maxAgeMs?: number } = {},
  ) {
    this.db = db;
    this.refreshIntervalMs = refreshIntervalMs;
    this.maxAgeMs = options.maxAgeMs ?? getAuthSnapshotMaxAgeMs();
    mkdirSync(walDir, { recursive: true });
    this.snapshotPath = join(walDir, 'auth-snapshot.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.snapshotPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.snapshotPath, 'utf8')) as Partial<AuthSnapshot>;
      if (parsed && parsed.sources && typeof parsed.sources === 'object') {
        this.snapshot = {
          version: 2,
          updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : '',
          sources: parsed.sources,
          known_sources: Array.isArray(parsed.known_sources) ? parsed.known_sources : undefined,
        };
        this.hasLoaded = Boolean(this.snapshot.updated_at);
      }
    } catch {
      // Ignore corrupt snapshot; refresh() will rebuild from PostgreSQL
    }
  }

  private saveToDisk(): void {
    const tmpPath = `${this.snapshotPath}.tmp`;
    const bytes = Buffer.from(JSON.stringify(this.snapshot), 'utf8');
    const fd = openSync(tmpPath, 'w', 0o600);
    try {
      let off = 0;
      while (off < bytes.length) {
        off += writeSync(fd, bytes, off, bytes.length - off);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, this.snapshotPath);
  }

  async refresh(): Promise<void> {
    try {
      const res = await this.db.query<{
        workspace_slug?: string | null;
        source_name: string;
        token_hash: string | null;
        expires_at: Date | string | null;
      }>(
        `SELECT COALESCE(w.slug, 'default') AS workspace_slug,
                s.name AS source_name,
                t.token_hash,
                t.expires_at
         FROM sources s
         LEFT JOIN workspaces w ON w.id = s.workspace_id
         LEFT JOIN source_auth_tokens sat ON sat.source_id = s.id
         LEFT JOIN auth_tokens t ON t.id = sat.token_id AND t.active = 1`,
      );

      const nextSources: Record<string, CachedTokenEntry[]> = {};
      const known = new Set<string>();
      for (const row of res.rows) {
        const wsSlug = (row.workspace_slug || 'default').trim().toLowerCase();
        const key = `${wsSlug}/${row.source_name}`;
        known.add(key);
        if (!nextSources[key]) nextSources[key] = [];
        if (row.token_hash) {
          nextSources[key].push({
            token_hash: row.token_hash,
            expires_at:
              row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at ?? null,
          });
        }
      }

      this.snapshot = {
        version: 2,
        updated_at: new Date().toISOString(),
        sources: nextSources,
        known_sources: [...known],
      };
      this.hasLoaded = true;
      this.lastError = null;
      this.saveToDisk();
    } catch (err) {
      // PostgreSQL down: keep serving from last verified snapshot until maxAgeMs expires
      this.lastError = err instanceof Error ? err.message : 'Database unavailable';
    }
  }

  start(): void {
    void this.refresh();
    if (this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, this.refreshIntervalMs);
    this.refreshTimer.unref?.();
  }

  stop(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  getHealth(): AuthPolicyHealth & { known_source_count: number } {
    const parsed = this.snapshot.updated_at ? Date.parse(this.snapshot.updated_at) : NaN;
    const ageMs = Number.isFinite(parsed) ? Math.max(0, Date.now() - parsed) : null;
    const protectedCount = Object.values(this.snapshot.sources).filter((v) => v.length > 0).length;
    const knownCount = this.snapshot.known_sources
      ? this.snapshot.known_sources.length
      : Object.keys(this.snapshot.sources).length;
    return {
      loaded: this.hasLoaded,
      updated_at: this.snapshot.updated_at || null,
      age_ms: ageMs,
      max_age_ms: this.maxAgeMs,
      stale: !this.hasLoaded || ageMs === null || ageMs > this.maxAgeMs,
      known_source_count: knownCount,
      protected_source_count: protectedCount,
      last_error: this.lastError,
    };
  }

  verify(
    sourceName: string,
    headers: Record<string, string>,
    workspaceSlug = 'default',
  ): TokenCacheVerifyResult {
    const health = this.getHealth();
    if (health.stale) {
      return {
        allowed: false,
        policy: 'unavailable',
        httpStatus: 503,
        reason: 'Source authorization policy is unavailable or expired; please retry.',
      };
    }

    const normalizedWs = (workspaceSlug || 'default').trim().toLowerCase();
    const scopedKey = `${normalizedWs}/${sourceName}`;
    const hasExplicitKey =
      Object.prototype.hasOwnProperty.call(this.snapshot.sources, scopedKey) ||
      (normalizedWs === 'default' && Object.prototype.hasOwnProperty.call(this.snapshot.sources, sourceName));

    const entries =
      this.snapshot.sources[scopedKey] ??
      (normalizedWs === 'default' ? this.snapshot.sources[sourceName] : undefined);

    if (!hasExplicitKey && this.lastError) {
      // Unknown source while PostgreSQL is unreachable -> fail closed (retryable 503)
      return {
        allowed: false,
        policy: 'unavailable',
        httpStatus: 503,
        reason: 'Source authorization policy could not be verified while database is degraded; please retry.',
      };
    }

    if (!entries || entries.length === 0) {
      return { allowed: true, policy: 'public', httpStatus: 200 };
    }

    const presented = extractSourceAuthToken(headers);
    if (!presented) {
      return {
        allowed: false,
        policy: 'protected',
        httpStatus: 401,
        reason: 'Missing auth token. Pass Authorization: Bearer <token>, X-API-Key, or X-HookRelay-Token.',
      };
    }

    const presentedBuf = createHash('sha256').update(presented, 'utf8').digest();
    const nowMs = Date.now();

    for (const entry of entries) {
      const storedBuf = Buffer.from(entry.token_hash, 'hex');
      if (storedBuf.length === presentedBuf.length && timingSafeEqual(presentedBuf, storedBuf)) {
        if (entry.expires_at && Date.parse(entry.expires_at) <= nowMs) {
          return {
            allowed: false,
            policy: 'protected',
            httpStatus: 401,
            reason: 'Auth token has expired.',
          };
        }
        return { allowed: true, policy: 'protected', httpStatus: 200 };
      }
    }

    return {
      allowed: false,
      policy: 'protected',
      httpStatus: 401,
      reason: 'Invalid auth token.',
    };
  }
}
