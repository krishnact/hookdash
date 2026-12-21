import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getEnvDefaultRuntimeLimits,
  getLiveRuntimeLimits,
  resetRuntimeLimits,
  runtimeLimitsEvents,
  saveRuntimeLimits,
  setLiveRuntimeLimitsForTests,
} from '../src/runtime-limits.js';
import { WebhookSpool } from '../src/ingestion/spool.js';

describe('live runtime limits (ENV defaults + PostgreSQL overrides)', () => {
  let store: Map<string, { value: string; updated_at: string }>;
  let mockDb: any;
  let tmpDir: string;

  beforeEach(() => {
    store = new Map();
    setLiveRuntimeLimitsForTests(null);
    tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-limits-test-'));

    mockDb = {
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT value, updated_at FROM settings')) {
          const row = store.get(params[0]);
          return { rows: row ? [row] : [] };
        }
        if (sql.includes('INSERT INTO settings')) {
          store.set(params[0], { value: params[1], updated_at: new Date().toISOString() });
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('DELETE FROM settings')) {
          store.delete(params[0]);
          return { rowCount: 1, rows: [] };
        }
        return { rows: [] };
      },
    };
  });

  afterEach(() => {
    setLiveRuntimeLimitsForTests(null);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('derives defaults from ENV vars and falls back safely on invalid values', () => {
    const cfg = getEnvDefaultRuntimeLimits({
      SPOOL_PENDING_WARN_THRESHOLD: '5000',
      SPOOL_REJECTED_WARN_THRESHOLD: 'not-a-number',
      SPOOL_REJECTED_MAX_FILES: '25000',
      SPOOL_REJECTED_RETENTION_DAYS: '14',
      ALLOW_WEBHOOK_LOOPS: 'true',
      HOOKRELAY_METRICS_PUBLIC: 'true',
      SHUTDOWN_PRE_STOP_MS: '3000',
      SHUTDOWN_DRAIN_TIMEOUT_MS: '45000',
    });

    expect(cfg).toEqual({
      spool_pending_warn_threshold: 5000,
      spool_rejected_warn_threshold: 100_000,
      spool_rejected_max_files: 25_000,
      spool_rejected_retention_days: 14,
      allow_webhook_loops: true,
      metrics_public: true,
      shutdown_pre_stop_ms: 3000,
      shutdown_drain_timeout_ms: 45_000,
    });
  });

  it('persists overrides, updates live cache immediately, emits events, and resets back to ENV defaults', async () => {
    const seen: boolean[] = [];
    const listener = (next: any) => seen.push(next.allow_webhook_loops);
    runtimeLimitsEvents.on('limits:updated', listener);

    try {
      const saved = await saveRuntimeLimits(mockDb, {
        spool_pending_warn_threshold: 250,
        allow_webhook_loops: true,
        metrics_public: true,
      });

      expect(saved.is_customized).toBe(true);
      expect(saved.settings.spool_pending_warn_threshold).toBe(250);
      expect(getLiveRuntimeLimits().allow_webhook_loops).toBe(true);
      expect(getLiveRuntimeLimits().metrics_public).toBe(true);
      expect(seen).toEqual([true]);

      const reset = await resetRuntimeLimits(mockDb);
      expect(reset.is_customized).toBe(false);
      expect(getLiveRuntimeLimits().allow_webhook_loops).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      runtimeLimitsEvents.off('limits:updated', listener);
    }
  });

  it('applies updated thresholds to WebhookSpool immediately without restart', () => {
    const spool = new WebhookSpool(tmpDir, async () => 'accepted', {
      pendingWarnThreshold: 100,
      rejectedWarnThreshold: 100,
      rejectedMaxFiles: 100,
      rejectedRetentionDays: 7,
    });

    spool.writeAndVerify({ sourceName: 'stripe', headers: {}, rawBody: Buffer.from('a') });
    spool.writeAndVerify({ sourceName: 'stripe', headers: {}, rawBody: Buffer.from('b') });
    expect(spool.getStatus().warning).toBe(false);

    spool.applyRuntimeLimits({
      pendingWarnThreshold: 2,
      rejectedWarnThreshold: 100,
      rejectedMaxFiles: 100,
      rejectedRetentionDays: 7,
    });
    expect(spool.getStatus().warning).toBe(true);
    expect(spool.getStatus().pending_warn_threshold).toBe(2);
  });
});
