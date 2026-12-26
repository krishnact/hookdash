import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { opendir, rename as renameAsync, stat as statAsync, unlink as unlinkAsync } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { nanoid } from 'nanoid';
import { getPool, withTransaction } from '../db/connection.js';
import { getProvider } from '../providers/registry.js';
import { parseBodyEventType } from './parser.js';
import { loadSourceRoutes } from '../routing.js';
import { dispatchEventDeliveries } from '../delivery/router-dispatch.js';
import { routeCommonPoolEvent } from '../delivery/pool-routing.js';
import type { Source } from '../types/index.js';
import type { EndpointRateLimiter } from '../delivery/rate-limiter.js';
import { deliveryEvents } from '../delivery/worker.js';
import { broadcastSSE, notifyDashboardEventNew } from '../api/sse.js';
import { metrics } from '../metrics.js';

export interface SpoolEnvelope {
  version: 1;
  event_id: string;
  workspace_slug?: string;
  source_name: string;
  headers: Record<string, string>;
  body_base64: string;
  query?: string;
  auth_token_valid?: boolean;
  sha256: string;
  received_at: string;
}

export interface SpoolStatus {
  spool_dir: string;
  recycle_bin_dir: string;
  pending_files: number;
  rejected_files: number;
  recycle_bin_files: number;
  recycle_bin_non_empty: boolean;
  oldest_pending_age_ms: number | null;
  draining: boolean;
  written_total: number;
  drained_total: number;
  rejected_total: number;
  moved_to_recycle_bin_total: number;
  pending_warn_threshold: number;
  rejected_warn_threshold: number;
  rejected_max_files: number;
  counts_approximate: boolean;
  warning: boolean;
  warning_reasons: string[];
  last_drain_at: string | null;
  last_drain_error: string | null;
}

export interface SpoolOptions {
  pendingWarnThreshold?: number;
  rejectedWarnThreshold?: number;
  rejectedMaxFiles?: number;
  rejectedRetentionDays?: number;
  drainBatchSize?: number;
  countScanCap?: number;
}

function parseEnvInt(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export type SpoolDrainHandler = (envelope: SpoolEnvelope) => Promise<'accepted' | 'rejected'>;

/**
 * Durable write-ahead disk spool for incoming webhooks.
 *
 * Every incoming event is:
 * 1. Written to a temp file and fsync'd to disk
 * 2. Atomically renamed into pending/
 * 3. Read back from disk and verified via SHA-256 checksum BEFORE returning 202 OK
 *
 * A background drainer replays pending/ files into PostgreSQL in FIFO order.
 * If PostgreSQL is down for maintenance or outage, events stay safely on disk
 * and drain automatically once PostgreSQL becomes reachable again.
 */
export class WebhookSpool {
  readonly spoolDir: string;
  readonly pendingDir: string;
  readonly rejectedDir: string;
  readonly recycleBinDir: string;
  readonly tmpDir: string;

  private seq = 0;
  private isStarted = false;
  private stopRequested = false;
  private isDraining = false;
  private drainImmediate: NodeJS.Immediate | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;

  private pendingWarnThreshold: number;
  private rejectedWarnThreshold: number;
  private rejectedMaxFiles: number;
  private rejectedRetentionDays: number;
  private readonly drainBatchSize: number;
  private countScanCap: number;

  private writtenTotal = 0;
  private drainedTotal = 0;
  private rejectedTotal = 0;
  private movedToRecycleBinTotal = 0;
  private pendingCount = 0;
  private rejectedCount = 0;
  private recycleBinCount = 0;
  private pendingCountCapped = false;
  private rejectedCountCapped = false;
  private recycleBinCountCapped = false;
  private oldestPendingMtimeMs: number | null = null;
  private countingDirs = false;
  private pruningRejected = false;
  private emptyingRecycleBin = false;
  private cancelPrune = false;
  private lastRecycleWarnAt = 0;
  private lastDrainAt: string | null = null;
  private lastDrainError: string | null = null;

  private handler: SpoolDrainHandler;

  constructor(spoolDir?: string, customHandler?: SpoolDrainHandler, options: SpoolOptions = {}) {
    this.spoolDir = resolve(spoolDir || process.env.SPOOL_DIR || './data/spool');
    this.pendingDir = join(this.spoolDir, 'pending');
    this.rejectedDir = join(this.spoolDir, 'rejected');
    this.recycleBinDir = join(this.spoolDir, 'recycle-bin');
    this.tmpDir = join(this.spoolDir, '.tmp');

    this.pendingWarnThreshold =
      options.pendingWarnThreshold ?? parseEnvInt('SPOOL_PENDING_WARN_THRESHOLD', 100_000, 1);
    this.rejectedWarnThreshold =
      options.rejectedWarnThreshold ?? parseEnvInt('SPOOL_REJECTED_WARN_THRESHOLD', 100_000, 1);
    this.rejectedMaxFiles =
      options.rejectedMaxFiles ?? parseEnvInt('SPOOL_REJECTED_MAX_FILES', 200_000, 0);
    this.rejectedRetentionDays =
      options.rejectedRetentionDays ?? parseEnvInt('SPOOL_REJECTED_RETENTION_DAYS', 7, 0);
    this.drainBatchSize = options.drainBatchSize ?? 500;
    this.countScanCap =
      options.countScanCap ??
      Math.max(Math.max(this.pendingWarnThreshold, this.rejectedWarnThreshold) * 5, 10_000);

    mkdirSync(this.pendingDir, { recursive: true });
    mkdirSync(this.rejectedDir, { recursive: true });
    mkdirSync(this.recycleBinDir, { recursive: true });
    mkdirSync(this.tmpDir, { recursive: true });

    // Clean any incomplete temp files left behind by a hard crash
    for (const file of readdirSync(this.tmpDir)) {
      try {
        unlinkSync(join(this.tmpDir, file));
      } catch {
        // Ignore
      }
    }

    this.handler = customHandler ?? ((env) => this.defaultDrainToPostgres(env));
  }

  setRateLimiter(rateLimiter: EndpointRateLimiter): void {
    this.rateLimiter = rateLimiter;
  }
  private rateLimiter: EndpointRateLimiter | null = null;

  /**
   * Apply updated runtime spool limits immediately without restarting.
   */
  applyRuntimeLimits(limits: {
    pendingWarnThreshold: number;
    rejectedWarnThreshold: number;
    rejectedMaxFiles: number;
    rejectedRetentionDays: number;
  }): void {
    const prevCap = this.countScanCap;
    this.pendingWarnThreshold = limits.pendingWarnThreshold;
    this.rejectedWarnThreshold = limits.rejectedWarnThreshold;
    this.rejectedMaxFiles = limits.rejectedMaxFiles;
    this.rejectedRetentionDays = limits.rejectedRetentionDays;
    this.countScanCap = Math.max(
      Math.max(this.pendingWarnThreshold, this.rejectedWarnThreshold) * 5,
      10_000,
    );

    if (
      this.isStarted &&
      this.countScanCap > prevCap &&
      (this.pendingCountCapped || this.rejectedCountCapped || this.recycleBinCountCapped)
    ) {
      void this.refreshCountsAsync();
    }
  }

  /**
   * Synchronously persist an incoming webhook to disk, fsync, atomically promote
   * to pending/, and read it back verifying SHA-256 integrity.
   */
  writeAndVerify(input: {
    eventId?: string;
    workspaceSlug?: string;
    sourceName: string;
    headers: Record<string, string>;
    rawBody: Buffer;
    query?: string;
    authTokenValid?: boolean;
  }): { eventId: string; filePath: string; sha256: string; receivedAt: string } {
    const eventId = input.eventId || nanoid();
    const receivedAt = new Date().toISOString();
    const sha256 = createHash('sha256').update(input.rawBody).digest('hex');
    const workspaceSlug = (input.workspaceSlug || 'default').trim().toLowerCase();

    const envelope: SpoolEnvelope = {
      version: 1,
      event_id: eventId,
      workspace_slug: workspaceSlug,
      source_name: input.sourceName,
      headers: input.headers,
      body_base64: input.rawBody.toString('base64'),
      query: input.query ?? '',
      auth_token_valid: input.authTokenValid ?? false,
      sha256,
      received_at: receivedAt,
    };

    const serialized = JSON.stringify(envelope);
    const bytes = Buffer.from(serialized, 'utf8');

    this.seq = (this.seq + 1) % 1_000_000;
    const filename = `${String(Date.now()).padStart(14, '0')}-${String(this.seq).padStart(6, '0')}-${eventId}.spool`;
    const tmpPath = join(this.tmpDir, filename);
    const pendingPath = join(this.pendingDir, filename);

    // 1. Write + fsync temp file
    const fd = openSync(tmpPath, 'w');
    try {
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(fd, bytes, offset, bytes.length - offset);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    // 2. Atomic rename into pending/
    renameSync(tmpPath, pendingPath);

    // 3. Read back from disk and verify SHA-256 integrity
    const readBackRaw = readFileSync(pendingPath, 'utf8');
    const verified = JSON.parse(readBackRaw) as SpoolEnvelope;
    const verifiedBody = Buffer.from(verified.body_base64, 'base64');
    const verifiedSha = createHash('sha256').update(verifiedBody).digest('hex');

    if (
      verified.event_id !== eventId ||
      verified.source_name !== input.sourceName ||
      verified.sha256 !== sha256 ||
      verifiedSha !== sha256
    ) {
      throw new Error('Disk spool read-back integrity verification failed');
    }

    this.writtenTotal++;
    this.pendingCount++;
    if (this.oldestPendingMtimeMs === null) {
      this.oldestPendingMtimeMs = Date.now();
    }
    this.scheduleDrain();
    return { eventId, filePath: pendingPath, sha256, receivedAt };
  }

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;
    this.stopRequested = false;
    void this.refreshCountsAsync();
    this.scheduleDrain();
    // Periodically prune expired or excess rejected spool files without blocking the event loop
    this.pruneTimer = setInterval(() => {
      void this.pruneRejectedOnce();
    }, 60 * 60 * 1000);
    this.pruneTimer.unref?.();
    setTimeout(() => {
      if (this.isStarted) void this.pruneRejectedOnce();
    }, 15_000).unref?.();
    console.log(
      `[hookrelay-spool] Durable disk spool ready at ${this.spoolDir} ` +
        `(warn: pending>=${this.pendingWarnThreshold}, rejected>=${this.rejectedWarnThreshold}, max rejected=${this.rejectedMaxFiles})`,
    );
  }

  /**
   * Bounded async count via `opendir` so startup and status checks never block
   * the event loop or allocate multi-million-entry arrays. Stops at `countScanCap`.
   */
  private async refreshCountsAsync(): Promise<void> {
    if (this.countingDirs) return;
    this.countingDirs = true;
    try {
      const scanDir = async (dirPath: string): Promise<{ count: number; capped: boolean }> => {
        let count = 0;
        const dir = await opendir(dirPath);
        for await (const entry of dir) {
          if (entry.name.endsWith('.spool')) {
            count++;
            if (count >= this.countScanCap) {
              return { count, capped: true };
            }
          }
        }
        return { count, capped: false };
      };

      const [pendingScan, rejectedScan, recycleScan] = await Promise.all([
        scanDir(this.pendingDir),
        scanDir(this.rejectedDir),
        scanDir(this.recycleBinDir),
      ]);

      this.pendingCount = Math.max(this.pendingCount, pendingScan.count);
      this.pendingCountCapped = pendingScan.capped;
      this.rejectedCount = Math.max(this.rejectedCount, rejectedScan.count);
      this.rejectedCountCapped = rejectedScan.capped;
      this.recycleBinCount = Math.max(this.recycleBinCount, recycleScan.count);
      this.recycleBinCountCapped = recycleScan.capped;
    } catch {
      // Ignore if directories are unavailable
    } finally {
      this.countingDirs = false;
    }
  }

  stop(): void {
    this.isStarted = false;
    this.stopRequested = true;
    if (this.drainImmediate) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  scheduleDrain(): void {
    if (!this.isStarted || this.isDraining || this.drainImmediate) return;
    this.drainImmediate = setImmediate(() => {
      this.drainImmediate = null;
      void this.drainOnce();
    });
  }

  private scheduleRetry(): void {
    if (!this.isStarted || this.retryTimer) return;
    const delayMs = Math.min(1000 * Math.pow(2, Math.min(this.consecutiveFailures, 3)), 5000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drainOnce();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /**
   * Read a bounded FIFO-friendly batch of pending spool filenames via async `opendir`
   * without loading an unbounded directory into RAM or blocking the event loop.
   */
  private async listPendingBatch(maxBatch: number): Promise<{ files: string[]; hasMore: boolean }> {
    const collected: string[] = [];
    let hasMore = false;
    const scanLimit = Math.max(maxBatch * 4, 2000);
    let scanned = 0;

    try {
      const dir = await opendir(this.pendingDir);
      for await (const entry of dir) {
        if (!entry.name.endsWith('.spool')) continue;
        collected.push(entry.name);
        scanned++;
        if (scanned >= scanLimit) {
          hasMore = true;
          break;
        }
      }
    } catch {
      return { files: [], hasMore: false };
    }

    collected.sort();
    if (collected.length > maxBatch) {
      hasMore = true;
      return { files: collected.slice(0, maxBatch), hasMore };
    }
    return { files: collected, hasMore };
  }

  async drainOnce(): Promise<{ drained: number; rejected: number; remaining: number }> {
    if (this.isDraining) {
      return { drained: 0, rejected: 0, remaining: this.pendingCount };
    }
    this.isDraining = true;

    let drained = 0;
    let rejected = 0;
    let hasMore = false;

    try {
      const batch = await this.listPendingBatch(this.drainBatchSize);
      const files = batch.files;
      hasMore = batch.hasMore;

      if (!hasMore) {
        this.pendingCount = files.length;
        this.pendingCountCapped = false;
      } else if (this.pendingCount < files.length) {
        this.pendingCount = files.length;
      }

      if (files.length > 0) {
        try {
          this.oldestPendingMtimeMs = statSync(join(this.pendingDir, files[0])).mtimeMs;
        } catch {
          this.oldestPendingMtimeMs = null;
        }
      } else {
        this.oldestPendingMtimeMs = null;
      }

      let dbFailed = false;
      for (let i = 0; i < files.length; i++) {
        if (this.stopRequested) break;
        const file = files[i];
        const fullPath = join(this.pendingDir, file);
        let envelope: SpoolEnvelope;

        try {
          const raw = readFileSync(fullPath, 'utf8');
          envelope = JSON.parse(raw) as SpoolEnvelope;
          const bodyBuf = Buffer.from(envelope.body_base64, 'base64');
          const actualSha = createHash('sha256').update(bodyBuf).digest('hex');
          if (actualSha !== envelope.sha256) {
            throw new Error('Checksum mismatch while draining spool file');
          }
        } catch (corruptErr) {
          // Move corrupted file aside so it doesn't block valid events
          this.moveToRejected(fullPath, file);
          rejected++;
          this.rejectedTotal++;
          this.pendingCount = Math.max(0, this.pendingCount - 1);
          this.lastDrainError = `Corrupted spool file ${file}: ${(corruptErr as Error).message}`;
          continue;
        }

        try {
          const outcome = await this.handler(envelope);
          if (outcome === 'rejected') {
            this.moveToRejected(fullPath, file);
            rejected++;
            this.rejectedTotal++;
          } else {
            unlinkSync(fullPath);
            drained++;
            this.drainedTotal++;
          }
          this.pendingCount = Math.max(0, this.pendingCount - 1);
          this.consecutiveFailures = 0;
          this.lastDrainError = null;
          this.lastDrainAt = new Date().toISOString();
        } catch (dbErr) {
          // PostgreSQL down or transient failure: KEEP file on disk and retry!
          dbFailed = true;
          this.consecutiveFailures++;
          this.lastDrainError = (dbErr as Error).message;
          this.scheduleRetry();
          break;
        }
      }

      if (!hasMore && !dbFailed && !this.stopRequested) {
        const after = await this.listPendingBatch(1);
        if (!after.hasMore && after.files.length === 0) {
          this.pendingCount = 0;
          this.pendingCountCapped = false;
          this.oldestPendingMtimeMs = null;
        }
      }

      return { drained, rejected, remaining: this.pendingCount };
    } finally {
      this.isDraining = false;
      if (hasMore && this.isStarted && !this.stopRequested && !this.retryTimer) {
        this.scheduleDrain();
      }
    }
  }

  private moveFileToRecycleBinSync(srcPath: string, filename: string): void {
    try {
      renameSync(srcPath, join(this.recycleBinDir, filename));
      this.recycleBinCount++;
      this.movedToRecycleBinTotal++;
      metrics.recordSpoolMovedToRecycleBin();
      const now = Date.now();
      if (now - this.lastRecycleWarnAt > 60_000) {
        this.lastRecycleWarnAt = now;
        console.warn(
          `[hookrelay-spool] Moved rejected event to spool/recycle-bin (cap=${this.rejectedMaxFiles}, moved_total=${this.movedToRecycleBinTotal}). Review or empty recycle-bin to clear warnings.`,
        );
      }
    } catch (err) {
      console.error(`[hookrelay-spool] Failed to move ${filename} to recycle-bin:`, (err as Error).message);
    }
  }

  private moveToRejected(fullPath: string, filename: string): void {
    // Hard cap moves excess rejected files to recycle-bin/ instead of deleting real payloads
    if (this.rejectedMaxFiles === 0 || this.rejectedCount >= this.rejectedMaxFiles) {
      this.moveFileToRecycleBinSync(fullPath, filename);
      return;
    }

    this.rejectedCount++;
    try {
      renameSync(fullPath, join(this.rejectedDir, filename));
    } catch {
      this.rejectedCount = Math.max(0, this.rejectedCount - 1);
      this.moveFileToRecycleBinSync(fullPath, filename);
    }
  }

  /**
   * Asynchronously move expired or over-cap files from `rejected/` into `recycle-bin/`
   * in small chunks yielding to the event loop — never deletes real payloads automatically.
   * Bounded by both `maxMoves` and `maxChecks` so millions of fresh files never
   * monopolize `pruningRejected` for minutes calling `statAsync`.
   */
  async pruneRejectedOnce(
    maxMoves = 1000,
    maxChecks = Math.max(maxMoves * 5, 5000),
  ): Promise<{ moved: number; more_remaining: boolean }> {
    if (this.pruningRejected) {
      return { moved: 0, more_remaining: false };
    }
    if (this.rejectedRetentionDays === 0 && this.rejectedCount <= this.rejectedMaxFiles) {
      return { moved: 0, more_remaining: false };
    }

    this.pruningRejected = true;
    this.cancelPrune = false;
    let moved = 0;
    let checked = 0;
    let stoppedEarly = false;
    const cutoffMs =
      this.rejectedRetentionDays > 0
        ? Date.now() - this.rejectedRetentionDays * 24 * 60 * 60 * 1000
        : null;
    const excessTarget = Math.max(0, this.rejectedCount - this.rejectedMaxFiles);

    try {
      const dir = await opendir(this.rejectedDir);
      for await (const entry of dir) {
        if (this.stopRequested || this.cancelPrune) {
          stoppedEarly = true;
          break;
        }
        if (!entry.name.endsWith('.spool')) continue;
        checked++;
        const fullPath = join(this.rejectedDir, entry.name);
        let shouldMove = false;

        if (moved < excessTarget) {
          shouldMove = true;
        } else if (cutoffMs !== null) {
          try {
            const st = await statAsync(fullPath);
            if (st.mtimeMs < cutoffMs) {
              shouldMove = true;
            }
          } catch {
            // File disappeared concurrently
          }
        }

        if (shouldMove) {
          try {
            await renameAsync(fullPath, join(this.recycleBinDir, entry.name));
            moved++;
            this.recycleBinCount++;
            this.movedToRecycleBinTotal++;
            metrics.recordSpoolMovedToRecycleBin();
            if (!this.rejectedCountCapped) {
              this.rejectedCount = Math.max(0, this.rejectedCount - 1);
            }
          } catch {
            // Ignore
          }
        }

        if (moved >= maxMoves || checked >= maxChecks) {
          stoppedEarly = true;
          break;
        }
        if (checked % 100 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (!stoppedEarly) {
        // Reached EOF cleanly: reconcile exact count
        this.rejectedCountCapped = false;
        this.rejectedCount = Math.max(0, checked - moved);
      }

      if (moved > 0) {
        console.warn(
          `[hookrelay-spool] Moved ${moved} file(s) from spool/rejected to spool/recycle-bin (recycle_bin: ${this.recycleBinCount}${this.recycleBinCountCapped ? '+' : ''})`,
        );
      }
      return { moved, more_remaining: stoppedEarly };
    } catch {
      return { moved, more_remaining: false };
    } finally {
      this.pruningRejected = false;
    }
  }

  /**
   * Manually move rejected spool files to `recycle-bin/` in a bounded, non-blocking batch.
   * Preserves payloads on disk for inspection/recovery — never deletes them.
   * Preempts any active background prune pass so manual clicks are never stuck returning 0.
   */
  async clearRejected(maxMoves = 5000): Promise<{
    moved: number;
    remaining: number;
    recycle_bin_files: number;
    counts_approximate: boolean;
    more_remaining: boolean;
    busy?: boolean;
  }> {
    if (this.pruningRejected) {
      this.cancelPrune = true;
      const deadline = Date.now() + 1500;
      while (this.pruningRejected && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      if (this.pruningRejected) {
        return {
          moved: 0,
          remaining: this.rejectedCount,
          recycle_bin_files: this.recycleBinCount,
          counts_approximate: this.rejectedCountCapped || this.recycleBinCountCapped,
          more_remaining: true,
          busy: true,
        };
      }
    }

    this.pruningRejected = true;
    this.cancelPrune = false;
    let moved = 0;
    let seenMore = false;
    let checked = 0;
    try {
      const dir = await opendir(this.rejectedDir);
      for await (const entry of dir) {
        if (!entry.name.endsWith('.spool')) continue;
        checked++;
        try {
          await renameAsync(
            join(this.rejectedDir, entry.name),
            join(this.recycleBinDir, entry.name),
          );
          moved++;
          this.recycleBinCount++;
          this.movedToRecycleBinTotal++;
          metrics.recordSpoolMovedToRecycleBin();
          if (!this.rejectedCountCapped) {
            this.rejectedCount = Math.max(0, this.rejectedCount - 1);
          }
        } catch {
          // Ignore
        }
        if (moved >= maxMoves) {
          seenMore = true;
          break;
        }
        if (moved % 100 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (!seenMore) {
        this.rejectedCount = Math.max(0, checked - moved);
        this.rejectedCountCapped = false;
      }

      return {
        moved,
        remaining: this.rejectedCount,
        recycle_bin_files: this.recycleBinCount,
        counts_approximate: this.rejectedCountCapped || this.recycleBinCountCapped,
        more_remaining: seenMore,
      };
    } finally {
      this.pruningRejected = false;
    }
  }

  /**
   * Explicitly and permanently delete files from `recycle-bin/` in a bounded batch.
   * Only invoked when an operator explicitly confirms permanent deletion.
   */
  async emptyRecycleBin(maxDeletes = 5000): Promise<{
    deleted: number;
    remaining: number;
    counts_approximate: boolean;
    more_remaining: boolean;
    busy?: boolean;
  }> {
    if (this.emptyingRecycleBin) {
      return {
        deleted: 0,
        remaining: this.recycleBinCount,
        counts_approximate: this.recycleBinCountCapped,
        more_remaining: true,
        busy: true,
      };
    }

    this.emptyingRecycleBin = true;
    let deleted = 0;
    let seenMore = false;
    let checked = 0;
    try {
      const dir = await opendir(this.recycleBinDir);
      for await (const entry of dir) {
        if (!entry.name.endsWith('.spool')) continue;
        checked++;
        try {
          await unlinkAsync(join(this.recycleBinDir, entry.name));
          deleted++;
          if (!this.recycleBinCountCapped) {
            this.recycleBinCount = Math.max(0, this.recycleBinCount - 1);
          }
        } catch {
          // Ignore
        }
        if (deleted >= maxDeletes) {
          seenMore = true;
          break;
        }
        if (deleted % 100 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (!seenMore) {
        this.recycleBinCount = Math.max(0, checked - deleted);
        this.recycleBinCountCapped = false;
      }

      return {
        deleted,
        remaining: this.recycleBinCount,
        counts_approximate: this.recycleBinCountCapped,
        more_remaining: seenMore,
      };
    } finally {
      this.emptyingRecycleBin = false;
    }
  }

  private async defaultDrainToPostgres(envelope: SpoolEnvelope): Promise<'accepted' | 'rejected'> {
    const db = getPool();
    const rawBody = Buffer.from(envelope.body_base64, 'base64');
    const workspaceSlug = (envelope.workspace_slug || 'default').trim().toLowerCase();

    const wsRes = await db.query<{ id: string; slug: string; organization_id: string }>(
      `SELECT id, slug, organization_id
       FROM workspaces
       WHERE id = $1 OR (organization_id = 'org_default' AND slug = $1)
       LIMIT 1`,
      [workspaceSlug],
    );
    const workspace = wsRes.rows[0];
    if (!workspace) {
      return 'rejected';
    }

    const sourceRes = await db.query<Source>(
      'SELECT * FROM sources WHERE workspace_id = $1 AND name = $2 AND active = 1',
      [workspace.id, envelope.source_name],
    );
    const source = sourceRes.rows[0];
    if (!source) {
      return 'rejected';
    }
    if (envelope.headers['x-hookrelay-http-method'] === 'GET' && Number(source.allow_get) !== 1) {
      return 'rejected';
    }

    if (source.rate_limit_count && source.rate_limit_window_sec && this.rateLimiter) {
      const rl = await this.rateLimiter.consume(
        `source:${source.id}`,
        source.rate_limit_count,
        source.rate_limit_window_sec,
      );
      if (!rl.allowed) {
        metrics.recordEventRateLimited(envelope.source_name);
        return 'rejected';
      }
    }

    const { parsed: parsedBody } = parseBodyEventType(rawBody);

    let signatureValid: boolean | null = null;
    if (source.signing_secret) {
      const provider = getProvider(source.provider);
      signatureValid = provider.verify(source.signing_secret, envelope.headers, rawBody);
      if (!signatureValid) {
        metrics.recordEventInvalidSignature(envelope.source_name);
        return 'rejected';
      }
    }

    let eventType: string | null = null;
    try {
      const provider = getProvider(source.provider);
      eventType = provider.extractEventType(envelope.headers, parsedBody ?? rawBody.toString('utf8'));
    } catch {
      // Optional
    }

    const contentType = envelope.headers['content-type'] ?? null;
    let deliveryCount = 0;

    const inserted = await withTransaction(async (client) => {
      const evInsert = await client.query(
        `INSERT INTO events (id, organization_id, workspace_id, source_id, event_type, headers, body, query, content_type, signature_valid, auth_token_valid, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          envelope.event_id,
          workspace.organization_id,
          workspace.id,
          source.id,
          eventType,
          JSON.stringify(envelope.headers),
          rawBody.toString('utf8'),
          envelope.query ?? '',
          contentType,
          signatureValid === null ? null : signatureValid ? 1 : 0,
          envelope.auth_token_valid ? 1 : 0,
          envelope.received_at,
        ],
      );

      // Idempotent guard: already committed in a previous drain attempt
      if ((evInsert.rowCount ?? 0) === 0) {
        return false;
      }

      if ((source as Source & { visibility?: string }).visibility === 'pool') {
        const pooled = await routeCommonPoolEvent(client, {
          poolEventId: envelope.event_id,
          poolSourceId: source.id,
          eventType,
          headers: envelope.headers,
          body: rawBody.toString('utf8'),
          query: envelope.query ?? '',
          contentType,
          signatureValid,
          authTokenValid: envelope.auth_token_valid,
          receivedAt: envelope.received_at,
        });
        deliveryCount = pooled.createdDeliveryIds.length;
      } else {
        const routes = await loadSourceRoutes(client, workspace.id, source.id);
        const deliveryIds = await dispatchEventDeliveries(client, {
          eventId: envelope.event_id,
          routes,
          receivedAt: envelope.received_at,
          workspace: { id: workspace.id, slug: workspace.slug },
          source: { id: source.id, name: source.name, provider: source.provider },
          eventType,
          headers: envelope.headers,
          body: rawBody.toString('utf8'),
          query: envelope.query ?? '',
          signatureValid,
          authTokenValid: envelope.auth_token_valid,
          contentType,
        });
        deliveryCount = deliveryIds.length;
      }

      if (deliveryCount > 0) {
        await client.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [envelope.event_id]);
      }
      return true;
    });

    if (inserted) {
      metrics.recordEventReceived(envelope.source_name);
      if (deliveryCount > 0) {
        deliveryEvents.emit('queue:wake');
      }
      broadcastSSE('event:new', {
        id: envelope.event_id,
        workspace_id: workspace.id,
        workspace_slug: workspace.slug,
        source_id: source.id,
        source_name: source.name,
        source_provider: source.provider,
        event_type: eventType,
        delivery_count: deliveryCount,
        received_at: envelope.received_at,
      });
      await notifyDashboardEventNew(db, workspace.slug);
    }

    return 'accepted';
  }

  getStatus(): SpoolStatus {
    const oldestAgeMs =
      this.pendingCount > 0 && this.oldestPendingMtimeMs !== null
        ? Math.max(0, Date.now() - this.oldestPendingMtimeMs)
        : null;

    const warningReasons: string[] = [];
    if (this.pendingCount >= this.pendingWarnThreshold) {
      warningReasons.push(
        `Pending spool files (${this.pendingCount.toLocaleString()}${this.pendingCountCapped ? '+' : ''}) reached warning threshold (${this.pendingWarnThreshold.toLocaleString()}).`,
      );
    }
    if (this.rejectedCount >= this.rejectedWarnThreshold) {
      warningReasons.push(
        `Rejected spool files (${this.rejectedCount.toLocaleString()}${this.rejectedCountCapped ? '+' : ''}) reached warning threshold (${this.rejectedWarnThreshold.toLocaleString()}).`,
      );
    }
    if (this.recycleBinCount > 0) {
      warningReasons.push(
        `Recycle bin contains ${this.recycleBinCount.toLocaleString()}${this.recycleBinCountCapped ? '+' : ''} preserved payload file(s) in spool/recycle-bin awaiting review or cleanup.`,
      );
    }

    return {
      spool_dir: this.spoolDir,
      recycle_bin_dir: this.recycleBinDir,
      pending_files: this.pendingCount,
      rejected_files: this.rejectedCount,
      recycle_bin_files: this.recycleBinCount,
      recycle_bin_non_empty: this.recycleBinCount > 0,
      oldest_pending_age_ms: oldestAgeMs,
      draining: this.isDraining,
      written_total: this.writtenTotal,
      drained_total: this.drainedTotal,
      rejected_total: this.rejectedTotal,
      moved_to_recycle_bin_total: this.movedToRecycleBinTotal,
      pending_warn_threshold: this.pendingWarnThreshold,
      rejected_warn_threshold: this.rejectedWarnThreshold,
      rejected_max_files: this.rejectedMaxFiles,
      counts_approximate:
        this.pendingCountCapped || this.rejectedCountCapped || this.recycleBinCountCapped,
      warning: warningReasons.length > 0,
      warning_reasons: warningReasons,
      last_drain_at: this.lastDrainAt,
      last_drain_error: this.lastDrainError,
    };
  }
}
