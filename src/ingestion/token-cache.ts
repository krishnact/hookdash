import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { extractSourceAuthToken } from '../auth-tokens.js';

interface CachedTokenEntry {
  token_hash: string;
  expires_at: string | null;
}

interface AuthSnapshot {
  updated_at: string;
  /** Map of source_name -> list of linked active token hashes (empty = open source) */
  sources: Record<string, CachedTokenEntry[]>;
}

/**
 * PG-outage-resilient read-through cache of source auth token hashes (SHA-256 only).
 * Persists atomically to disk (mode 0600) so the isolated `ingest` process can keep
 * verifying token-protected webhooks fail-closed even while PostgreSQL is down.
 */
export class SourceTokenCache {
  private readonly snapshotPath: string;
  private snapshot: AuthSnapshot = { updated_at: new Date(0).toISOString(), sources: {} };
  private refreshTimer: NodeJS.Timeout | null = null;
  private db: Pool;
  private refreshIntervalMs: number;

  constructor(db: Pool, walDir: string, refreshIntervalMs = 10_000) {
    this.db = db;
    this.refreshIntervalMs = refreshIntervalMs;
    mkdirSync(walDir, { recursive: true });
    this.snapshotPath = join(walDir, 'auth-snapshot.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.snapshotPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.snapshotPath, 'utf8')) as AuthSnapshot;
      if (parsed && parsed.sources && typeof parsed.sources === 'object') {
        this.snapshot = parsed;
      }
    } catch {
      // Ignore corrupt snapshot; refresh() will rebuild from PostgreSQL
    }
  }

  private saveToDisk(): void {
    const tmpPath = `${this.snapshotPath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.snapshot), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, this.snapshotPath);
  }

  async refresh(): Promise<void> {
    try {
      const res = await this.db.query<{
        workspace_slug: string;
        source_name: string;
        token_hash: string;
        expires_at: Date | string | null;
      }>(
        `SELECT COALESCE(w.slug, 'default') AS workspace_slug,
                s.name AS source_name,
                t.token_hash,
                t.expires_at
         FROM sources s
         LEFT JOIN workspaces w ON w.id = s.workspace_id
         JOIN source_auth_tokens sat ON sat.source_id = s.id
         JOIN auth_tokens t ON t.id = sat.token_id
         WHERE t.active = 1`,
      );

      const nextSources: Record<string, CachedTokenEntry[]> = {};
      for (const row of res.rows) {
        const wsSlug = (row.workspace_slug || 'default').trim().toLowerCase();
        const key = `${wsSlug}/${row.source_name}`;
        if (!nextSources[key]) nextSources[key] = [];
        nextSources[key].push({
          token_hash: row.token_hash,
          expires_at:
            row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at ?? null,
        });
      }

      this.snapshot = {
        updated_at: new Date().toISOString(),
        sources: nextSources,
      };
      this.saveToDisk();
    } catch {
      // PostgreSQL down: keep serving from last verified in-memory / on-disk snapshot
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

  verify(
    sourceName: string,
    headers: Record<string, string>,
    workspaceSlug = 'default',
  ): { allowed: boolean; reason?: string } {
    const normalizedWs = (workspaceSlug || 'default').trim().toLowerCase();
    const entries =
      this.snapshot.sources[`${normalizedWs}/${sourceName}`] ??
      (normalizedWs === 'default' ? this.snapshot.sources[sourceName] : undefined);
    if (!entries || entries.length === 0) {
      return { allowed: true };
    }

    const presented = extractSourceAuthToken(headers);
    if (!presented) {
      return {
        allowed: false,
        reason: 'Missing auth token. Pass Authorization: Bearer <token>, X-API-Key, or X-HookRelay-Token.',
      };
    }

    const presentedBuf = createHash('sha256').update(presented, 'utf8').digest();
    const nowMs = Date.now();

    for (const entry of entries) {
      const storedBuf = Buffer.from(entry.token_hash, 'hex');
      if (storedBuf.length === presentedBuf.length && timingSafeEqual(presentedBuf, storedBuf)) {
        if (entry.expires_at && Date.parse(entry.expires_at) <= nowMs) {
          return { allowed: false, reason: 'Auth token has expired.' };
        }
        return { allowed: true };
      }
    }

    return { allowed: false, reason: 'Invalid auth token.' };
  }
}
