import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { nanoid } from 'nanoid';
import { getPool, withTransaction } from '../db/connection.js';
import { getProvider } from '../providers/registry.js';
import { parseBodyEventType } from './parser.js';
import { loadSourceRoutes } from '../routing.js';
import { dispatchEventDeliveries } from '../delivery/router-dispatch.js';
import { routeCommonPoolEvent } from '../delivery/pool-routing.js';
import type { SpoolEnvelope } from './spool.js';
import type { Source } from '../types/index.js';
import type { EndpointRateLimiter } from '../delivery/rate-limiter.js';
import { deliveryEvents } from '../delivery/worker.js';
import { broadcastSSE, notifyDashboardEventNew } from '../api/sse.js';
import { metrics } from '../metrics.js';

/**
 * Record frame format (big-endian, crash-safe):
 *   [ 4 bytes: uint32BE payloadLength ][ 32 bytes: SHA-256(payloadBytes) ][ payloadBytes ]
 */
export const WAL_FRAME_HEADER_BYTES = 36;
export const WAL_MAX_RECORD_BYTES = 16 * 1024 * 1024;
export const WAL_DEFAULT_SEGMENT_BYTES = 64 * 1024 * 1024; // 64 MB rotation limit (NOT a write buffer!)
export const WAL_DEFAULT_GROUP_COMMIT_MS = 3;
export const WAL_DEFAULT_REJECTED_MAX_BYTES = 256 * 1024 * 1024;
export const WAL_DEFAULT_FREE_WARN_BYTES = 512 * 1024 * 1024; // 512 MB warning threshold
export const WAL_DEFAULT_FREE_CRITICAL_BYTES = 128 * 1024 * 1024; // 128 MB critical reserve

export type WalDiskPressure = 'ok' | 'warning' | 'critical';

export class WalCapacityError extends Error {
  readonly code = 'WAL_CAPACITY_CRITICAL';
  constructor(message: string) {
    super(message);
    this.name = 'WalCapacityError';
  }
}

const SEGMENT_FILE_REGEX = /^wal-(\d{6,})\.log$/;

export interface WalCheckpoint {
  segment: number;
  offset: number;
}

export interface WalOptions {
  /** Rotate segment file when it reaches this size (bytes). Default: 64 MB. */
  maxSegmentBytes?: number;
  /** Group-commit fsync window in ms. 0 = strict immediate fsync per request. Default: 3ms. */
  groupCommitMs?: number;
  /** Max records coalesced into one group-commit batch. Default: 64. */
  maxBatchSize?: number;
  /** Read back written frame bytes and verify SHA-256 before resolving 202. Default: true. */
  verifyReadBack?: boolean;
  /** Soft cap on rejected.log before overflowing to recycle-bin.log. Default: 256 MB. */
  rejectedMaxBytes?: number;
  /** Warn when available filesystem bytes fall below this threshold. Default: 512 MB. */
  freeSpaceWarnBytes?: number;
  /** Refuse new writes (retryable 503) when free bytes minus queued writes fall below this reserve. Default: 128 MB. */
  freeSpaceCriticalBytes?: number;
  /** Hysteresis margin in bytes required above threshold before clearing warning/critical state. Default: 10% of critical (min 1 byte). */
  freeSpaceHysteresisBytes?: number;
  /** Optional injectable hooks for testing ENOSPC, short writes, and fsync failures. */
  getAvailableBytes?: () => number | null;
  writeSyncFn?: typeof writeSync;
  fsyncSyncFn?: typeof fsyncSync;
}

export interface WalCorruptionEvent {
  segment: number;
  offset: number;
  reason: 'invalid_frame_length' | 'checksum_mismatch_mid_segment' | 'tail_checksum_mismatch';
  detail: string;
}

export interface WalStatus {
  wal_dir: string;
  active_segment: number;
  active_segment_bytes: number;
  segment_count: number;
  checkpoint: WalCheckpoint;
  pending_bytes: number;
  rejected_bytes: number;
  recycle_bin_bytes: number;
  recycle_bin_non_empty: boolean;
  written_total: number;
  drained_total: number;
  rejected_total: number;
  moved_to_recycle_bin_total: number;
  group_commit_ms: number;
  fsync_batches_total: number;
  draining: boolean;
  recovery_halted: boolean;
  corruption_events: WalCorruptionEvent[];
  disk_pressure: WalDiskPressure;
  available_bytes: number | null;
  queued_write_bytes: number;
  free_space_warn_bytes: number;
  free_space_critical_bytes: number;
  oldest_pending_age_ms: number | null;
  write_failures_total: number;
  warnings: string[];
  last_drain_at: string | null;
  last_drain_error: string | null;
}

export type WalDrainHandler = (envelope: SpoolEnvelope) => Promise<'accepted' | 'rejected'>;

interface PendingWriteItem {
  frame: Buffer;
  eventId: string;
  sha256: string;
  receivedAt: string;
  resolve: (result: { eventId: string; segment: number; offset: number; sha256: string; receivedAt: string }) => void;
  reject: (err: Error) => void;
}

export function formatSegmentFilename(segment: number): string {
  return `wal-${String(segment).padStart(6, '0')}.log`;
}

export function encodeWalFrame(payload: Buffer): Buffer {
  if (payload.length > WAL_MAX_RECORD_BYTES) {
    throw new Error(`WAL record exceeds max size (${WAL_MAX_RECORD_BYTES} bytes)`);
  }
  const digest = createHash('sha256').update(payload).digest();
  const frame = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  digest.copy(frame, 4);
  payload.copy(frame, WAL_FRAME_HEADER_BYTES);
  return frame;
}

export function verifyWalFrame(frame: Buffer): Buffer {
  if (frame.length < WAL_FRAME_HEADER_BYTES) {
    throw new Error('Truncated WAL frame header');
  }
  const payloadLen = frame.readUInt32BE(0);
  if (payloadLen > WAL_MAX_RECORD_BYTES || frame.length !== WAL_FRAME_HEADER_BYTES + payloadLen) {
    throw new Error('WAL frame length mismatch');
  }
  const expectedSha = frame.subarray(4, WAL_FRAME_HEADER_BYTES);
  const payload = frame.subarray(WAL_FRAME_HEADER_BYTES);
  const actualSha = createHash('sha256').update(payload).digest();
  if (!expectedSha.equals(actualSha)) {
    throw new Error('WAL frame SHA-256 checksum mismatch');
  }
  return payload;
}

/**
 * Segmented, append-only Write-Ahead Log (WAL) with group-commit fsync,
 * optional read-back SHA-256 verification, crash-safe tail recovery,
 * and append-only rejected / recycle-bin logs (zero inode explosion).
 */
export class SegmentedWal {
  readonly walDir: string;
  readonly checkpointPath: string;
  readonly rejectedLogPath: string;
  readonly recycleBinLogPath: string;

  private readonly maxSegmentBytes: number;
  private readonly groupCommitMs: number;
  private readonly maxBatchSize: number;
  private readonly verifyReadBack: boolean;
  private readonly rejectedMaxBytes: number;
  private readonly freeSpaceWarnBytes: number;
  private readonly freeSpaceCriticalBytes: number;
  private readonly freeSpaceHysteresisBytes: number;
  private readonly getAvailableBytesFn: () => number | null;
  private readonly writeSyncFn: typeof writeSync;
  private readonly fsyncSyncFn: typeof fsyncSync;

  private activeSegment = 1;
  private activeSegmentBytes = 0;
  private activeFd: number | null = null;
  private segmentSizes = new Map<number, number>();

  private checkpoint: WalCheckpoint = { segment: 1, offset: 0 };
  private writeQueue: PendingWriteItem[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private isFlushing = false;

  private isStarted = false;
  private stopRequested = false;
  private isDraining = false;
  private drainImmediate: NodeJS.Immediate | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;

  private writtenTotal = 0;
  private drainedTotal = 0;
  private rejectedTotal = 0;
  private movedToRecycleBinTotal = 0;
  private fsyncBatchesTotal = 0;
  private rejectedBytes = 0;
  private recycleBinBytes = 0;
  private lastDrainAt: string | null = null;
  private lastDrainError: string | null = null;
  private recoveryHalted = false;
  private corruptionEvents: WalCorruptionEvent[] = [];
  private writeFailuresTotal = 0;
  private diskPressure: WalDiskPressure = 'ok';
  private queuedWriteBytes = 0;
  private oldestPendingAtMs: number | null = null;

  private handler: WalDrainHandler;
  private rateLimiter: EndpointRateLimiter | null = null;

  constructor(walDir?: string, customHandler?: WalDrainHandler, options: WalOptions = {}) {
    this.walDir = resolve(walDir || process.env.WAL_DIR || './data/wal');
    this.checkpointPath = join(this.walDir, 'wal.checkpoint');
    this.rejectedLogPath = join(this.walDir, 'rejected.log');
    this.recycleBinLogPath = join(this.walDir, 'recycle-bin.log');

    this.maxSegmentBytes = options.maxSegmentBytes ?? parsePositiveEnv('WAL_SEGMENT_MAX_BYTES', WAL_DEFAULT_SEGMENT_BYTES);
    this.groupCommitMs = options.groupCommitMs ?? parseNonNegativeEnv('WAL_GROUP_COMMIT_MS', WAL_DEFAULT_GROUP_COMMIT_MS);
    this.maxBatchSize = options.maxBatchSize ?? 64;
    this.verifyReadBack = options.verifyReadBack ?? true;
    this.rejectedMaxBytes = options.rejectedMaxBytes ?? WAL_DEFAULT_REJECTED_MAX_BYTES;
    this.freeSpaceWarnBytes = options.freeSpaceWarnBytes ?? parseNonNegativeEnv('WAL_FREE_SPACE_WARN_BYTES', WAL_DEFAULT_FREE_WARN_BYTES);
    this.freeSpaceCriticalBytes = options.freeSpaceCriticalBytes ?? parseNonNegativeEnv('WAL_FREE_SPACE_CRITICAL_BYTES', WAL_DEFAULT_FREE_CRITICAL_BYTES);
    this.freeSpaceHysteresisBytes =
      options.freeSpaceHysteresisBytes ?? Math.max(1, Math.floor(this.freeSpaceCriticalBytes * 0.1));
    this.getAvailableBytesFn = options.getAvailableBytes ?? (() => readFilesystemFreeBytes(this.walDir));
    this.writeSyncFn = options.writeSyncFn ?? writeSync;
    this.fsyncSyncFn = options.fsyncSyncFn ?? fsyncSync;

    mkdirSync(this.walDir, { recursive: true });
    this.handler = customHandler ?? ((env) => this.defaultDrainToPostgres(env));

    this.initFromDisk();
  }

  setRateLimiter(rateLimiter: EndpointRateLimiter): void {
    this.rateLimiter = rateLimiter;
  }

  private segmentPath(segment: number): string {
    return join(this.walDir, formatSegmentFilename(segment));
  }

  private initFromDisk(): void {
    const existingSegments = this.discoverSegments();
    this.checkpoint = this.loadCheckpoint();

    if (existingSegments.length === 0) {
      this.activeSegment = Math.max(1, this.checkpoint.segment);
      this.checkpoint = { segment: this.activeSegment, offset: 0 };
      this.openActiveSegment(this.activeSegment);
      this.persistCheckpoint(this.checkpoint);
    } else {
      for (const seg of existingSegments) {
        const size = statSync(this.segmentPath(seg)).size;
        this.segmentSizes.set(seg, size);
      }
      this.activeSegment = existingSegments[existingSegments.length - 1];
      if (this.checkpoint.segment < existingSegments[0]) {
        this.checkpoint = { segment: existingSegments[0], offset: 0 };
      }
      this.recoverSegmentTail(this.activeSegment);
      this.openActiveSegment(this.activeSegment);
    }

    this.rejectedBytes = existsSync(this.rejectedLogPath) ? statSync(this.rejectedLogPath).size : 0;
    this.recycleBinBytes = existsSync(this.recycleBinLogPath) ? statSync(this.recycleBinLogPath).size : 0;
  }

  private discoverSegments(): number[] {
    const out: number[] = [];
    for (const file of readdirSync(this.walDir)) {
      const m = SEGMENT_FILE_REGEX.exec(file);
      if (m) out.push(Number.parseInt(m[1], 10));
    }
    return out.sort((a, b) => a - b);
  }

  private loadCheckpoint(): WalCheckpoint {
    if (!existsSync(this.checkpointPath)) {
      return { segment: 1, offset: 0 };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.checkpointPath, 'utf8')) as Partial<WalCheckpoint>;
      const segment = Number(parsed.segment);
      const offset = Number(parsed.offset);
      if (Number.isInteger(segment) && segment >= 1 && Number.isInteger(offset) && offset >= 0) {
        return { segment, offset };
      }
    } catch {
      // Fall back to segment 1 offset 0
    }
    return { segment: 1, offset: 0 };
  }

  private evaluateDiskPressure(incomingBytes = 0): {
    pressure: WalDiskPressure;
    availableBytes: number | null;
  } {
    const rawFree = this.getAvailableBytesFn();
    if (rawFree === null || !Number.isFinite(rawFree)) {
      return { pressure: this.diskPressure, availableBytes: null };
    }
    const effectiveFree = Math.max(0, rawFree - this.queuedWriteBytes - incomingBytes);
    const prev = this.diskPressure;
    let next: WalDiskPressure = 'ok';

    if (effectiveFree <= this.freeSpaceCriticalBytes) {
      next = 'critical';
    } else if (prev === 'critical' && effectiveFree < this.freeSpaceCriticalBytes + this.freeSpaceHysteresisBytes) {
      next = 'critical';
    } else if (effectiveFree <= this.freeSpaceWarnBytes) {
      next = 'warning';
    } else if (prev === 'warning' && effectiveFree < this.freeSpaceWarnBytes + this.freeSpaceHysteresisBytes) {
      next = 'warning';
    }

    this.diskPressure = next;
    return { pressure: next, availableBytes: rawFree };
  }

  private fsyncDirectory(): void {
    // Directory fsync makes file creations, renames, and checkpoints crash-durable on POSIX.
    // Windows rejects fsync on directory handles, so skip only EPERM/EINVAL/EBADF/EISDIR.
    try {
      const dirFd = openSync(this.walDir, 'r');
      try {
        this.fsyncSyncFn(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'EPERM' || code === 'EINVAL' || code === 'EBADF' || code === 'EISDIR' || code === 'ENOTSUP') {
        return;
      }
      throw err;
    }
  }

  private persistCheckpoint(cp: WalCheckpoint): void {
    const tmpPath = `${this.checkpointPath}.tmp`;
    const bytes = Buffer.from(JSON.stringify(cp), 'utf8');
    const fd = openSync(tmpPath, 'w');
    try {
      writeAllSync(fd, bytes, undefined, this.writeSyncFn);
      this.fsyncSyncFn(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, this.checkpointPath);
    this.fsyncDirectory();
    this.checkpoint = cp;
  }

  /**
   * Scan the active segment starting from checkpoint offset (if same segment) or 0.
   *
   * - Auto-truncates ONLY demonstrably incomplete final writes (truncated header or
   *   incomplete payload with valid frame length at EOF).
   * - Preserves the original file intact on ambiguous corruption (invalid length header,
   *   or checksum failure at EOF) and halts recovery for explicit inspection.
   * - Allows drainOnce() to quarantine mid-segment checksum failures when framing
   *   boundaries are verified intact by subsequent valid frames.
   */
  private recoverSegmentTail(segment: number): void {
    const filePath = this.segmentPath(segment);
    if (!existsSync(filePath)) return;

    const startOffset = segment === this.checkpoint.segment ? this.checkpoint.offset : 0;
    const fileSize = statSync(filePath).size;
    if (startOffset >= fileSize) {
      this.segmentSizes.set(segment, fileSize);
      return;
    }

    const fd = openSync(filePath, 'r+');
    try {
      let pos = startOffset;
      const header = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES);

      while (pos < fileSize) {
        // Case A: demonstrably incomplete final header
        if (fileSize - pos < WAL_FRAME_HEADER_BYTES) {
          console.warn(`[hookrelay-wal] Truncating incomplete tail header in ${formatSegmentFilename(segment)} at offset ${pos}`);
          ftruncateSync(fd, pos);
          fsyncSync(fd);
          this.segmentSizes.set(segment, pos);
          return;
        }
        readFullySync(fd, header, pos);
        const payloadLen = header.readUInt32BE(0);

        // Case C: corrupt / impossible length header -> framing untrustworthy, NEVER truncate
        if (payloadLen === 0 || payloadLen > WAL_MAX_RECORD_BYTES) {
          const detail = `Invalid frame length ${payloadLen} in ${formatSegmentFilename(segment)} at offset ${pos}; preserving file and halting recovery.`;
          console.error(`[hookrelay-wal] ${detail}`);
          this.corruptionEvents.push({ segment, offset: pos, reason: 'invalid_frame_length', detail });
          this.recoveryHalted = true;
          this.lastDrainError = detail;
          this.segmentSizes.set(segment, fileSize);
          return;
        }

        const frameLen = WAL_FRAME_HEADER_BYTES + payloadLen;
        // Case B: demonstrably incomplete final frame payload (EOF mid-frame)
        if (pos + frameLen > fileSize) {
          console.warn(`[hookrelay-wal] Truncating incomplete tail frame in ${formatSegmentFilename(segment)} at offset ${pos}`);
          ftruncateSync(fd, pos);
          fsyncSync(fd);
          this.segmentSizes.set(segment, pos);
          return;
        }

        const frameBuf = Buffer.allocUnsafe(frameLen);
        readFullySync(fd, frameBuf, pos);
        try {
          verifyWalFrame(frameBuf);
        } catch (err) {
          const nextPos = pos + frameLen;
          if (nextPos < fileSize && this.hasValidFrameAt(fd, nextPos, fileSize)) {
            // Case D1: Mid-segment damaged frame, next boundary is demonstrably valid -> preserve file & continue scan
            const detail = `Damaged frame in ${formatSegmentFilename(segment)} at offset ${pos} (${(err as Error).message}); next frame boundary is intact, will quarantine during drain.`;
            console.warn(`[hookrelay-wal] ${detail}`);
            this.corruptionEvents.push({ segment, offset: pos, reason: 'checksum_mismatch_mid_segment', detail });
            pos = nextPos;
            continue;
          }
          // Case D2: Ambiguous checksum mismatch at EOF or unverified boundary -> preserve file & halt!
          const detail = `Ambiguous checksum mismatch in ${formatSegmentFilename(segment)} at offset ${pos} (${(err as Error).message}); preserving original file and halting recovery.`;
          console.error(`[hookrelay-wal] ${detail}`);
          this.corruptionEvents.push({ segment, offset: pos, reason: 'tail_checksum_mismatch', detail });
          this.recoveryHalted = true;
          this.lastDrainError = detail;
          this.segmentSizes.set(segment, fileSize);
          return;
        }
        pos += frameLen;
      }
      this.segmentSizes.set(segment, fileSize);
    } finally {
      closeSync(fd);
    }
  }

  private hasValidFrameAt(fd: number, offset: number, fileSize: number): boolean {
    if (fileSize - offset < WAL_FRAME_HEADER_BYTES) return false;
    const header = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES);
    readFullySync(fd, header, offset);
    const len = header.readUInt32BE(0);
    if (len === 0 || len > WAL_MAX_RECORD_BYTES) return false;
    const totalLen = WAL_FRAME_HEADER_BYTES + len;
    if (offset + totalLen > fileSize) return false;
    const buf = Buffer.allocUnsafe(totalLen);
    readFullySync(fd, buf, offset);
    try {
      verifyWalFrame(buf);
      return true;
    } catch {
      return false;
    }
  }

  private openActiveSegment(segment: number): void {
    if (this.activeFd !== null) {
      try {
        closeSync(this.activeFd);
      } catch {
        // Ignore
      }
      this.activeFd = null;
    }
    const filePath = this.segmentPath(segment);
    const createdNew = !existsSync(filePath);
    // Use r+/w+ instead of a+ so POSIX O_APPEND never overrides positioned pwrite offsets
    this.activeFd = createdNew ? openSync(filePath, 'w+') : openSync(filePath, 'r+');
    if (createdNew) {
      this.fsyncSyncFn(this.activeFd);
      this.fsyncDirectory();
    }
    const size = statSync(filePath).size;
    this.activeSegment = segment;
    this.activeSegmentBytes = size;
    this.segmentSizes.set(segment, size);
  }

  /**
   * Durably append an incoming webhook to the active WAL segment.
   * Resolves ONLY after fsync (and optional read-back SHA-256 verify) succeeds.
   */
  appendAndVerify(input: {
    eventId?: string;
    workspaceSlug?: string;
    sourceName: string;
    headers: Record<string, string>;
    rawBody: Buffer;
    query?: string;
    authTokenValid?: boolean;
  }): Promise<{ eventId: string; segment: number; offset: number; sha256: string; receivedAt: string }> {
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
    const payloadBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
    const frame = encodeWalFrame(payloadBytes);

    if (this.recoveryHalted) {
      this.writeFailuresTotal++;
      return Promise.reject(new WalCapacityError('WAL recovery is halted pending manual inspection; refusing new writes.'));
    }

    const capacity = this.evaluateDiskPressure(frame.length);
    if (capacity.pressure === 'critical') {
      this.writeFailuresTotal++;
      return Promise.reject(
        new WalCapacityError(
          `Insufficient disk space for WAL durability (available=${capacity.availableBytes ?? 0}B, reserve=${this.freeSpaceCriticalBytes}B, queued=${this.queuedWriteBytes}B).`,
        ),
      );
    }

    this.queuedWriteBytes += frame.length;
    if (this.oldestPendingAtMs === null) {
      this.oldestPendingAtMs = Date.now();
    }

    return new Promise((resolvePromise, rejectPromise) => {
      this.writeQueue.push({
        frame,
        eventId,
        sha256,
        receivedAt,
        resolve: resolvePromise,
        reject: rejectPromise,
      });

      if (this.groupCommitMs === 0 || this.writeQueue.length >= this.maxBatchSize) {
        this.flushPendingWrites();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushPendingWrites();
        }, this.groupCommitMs);
      }
    });
  }

  flushPendingWrites(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.isFlushing || this.writeQueue.length === 0) return;

    this.isFlushing = true;
    const batch = this.writeQueue;
    this.writeQueue = [];
    const batchTotalBytes = batch.reduce((sum, i) => sum + i.frame.length, 0);
    this.queuedWriteBytes = Math.max(0, this.queuedWriteBytes - batchTotalBytes);

    try {
      // Group items per segment (rotating when active segment hits maxSegmentBytes)
      let currentOffset = this.activeSegmentBytes;
      let batchStartOffset = currentOffset;
      let batchFrames: Buffer[] = [];
      let batchItems: Array<{ item: PendingWriteItem; segment: number; offset: number }> = [];

      const commitGroup = () => {
        if (batchFrames.length === 0) return;
        const combined = batchFrames.length === 1 ? batchFrames[0] : Buffer.concat(batchFrames);
        const fd = this.activeFd!;
        writeAllSync(fd, combined, batchStartOffset, this.writeSyncFn);
        this.fsyncSyncFn(fd);
        this.fsyncBatchesTotal++;

        if (this.verifyReadBack) {
          const readBack = Buffer.allocUnsafe(combined.length);
          readFullySync(fd, readBack, batchStartOffset);
          let rel = 0;
          for (const frame of batchFrames) {
            const slice = readBack.subarray(rel, rel + frame.length);
            verifyWalFrame(slice);
            rel += frame.length;
          }
        }

        this.activeSegmentBytes = batchStartOffset + combined.length;
        this.segmentSizes.set(this.activeSegment, this.activeSegmentBytes);
        for (const entry of batchItems) {
          this.writtenTotal++;
          entry.item.resolve({
            eventId: entry.item.eventId,
            segment: entry.segment,
            offset: entry.offset,
            sha256: entry.item.sha256,
            receivedAt: entry.item.receivedAt,
          });
        }

        batchFrames = [];
        batchItems = [];
      };

      for (const item of batch) {
        if (
          batchFrames.length > 0 &&
          currentOffset + item.frame.length > this.maxSegmentBytes
        ) {
          commitGroup();
          this.openActiveSegment(this.activeSegment + 1);
          currentOffset = 0;
          batchStartOffset = 0;
        } else if (
          batchFrames.length === 0 &&
          this.activeSegmentBytes > 0 &&
          this.activeSegmentBytes + item.frame.length > this.maxSegmentBytes
        ) {
          this.openActiveSegment(this.activeSegment + 1);
          currentOffset = 0;
          batchStartOffset = 0;
        }

        batchFrames.push(item.frame);
        batchItems.push({ item, segment: this.activeSegment, offset: currentOffset });
        currentOffset += item.frame.length;
      }

      commitGroup();
      this.scheduleDrain();
    } catch (err) {
      this.writeFailuresTotal += batch.length;
      const errorObj = err instanceof Error ? err : new Error(String(err));
      // Best-effort truncate any partial bytes beyond last acknowledged offset so earlier records remain intact
      if (this.activeFd !== null) {
        try {
          ftruncateSync(this.activeFd, this.activeSegmentBytes);
          this.fsyncSyncFn(this.activeFd);
        } catch {
          // Best-effort rollback only
        }
      }
      for (const item of batch) {
        item.reject(errorObj);
      }
    } finally {
      this.isFlushing = false;
      if (this.writeQueue.length > 0) {
        this.flushPendingWrites();
      }
    }
  }

  start(): void {
    if (this.isStarted) return;
    this.isStarted = true;
    this.stopRequested = false;
    this.scheduleDrain();
    console.log(
      `[hookrelay-wal] Segmented WAL ready at ${this.walDir} ` +
        `(segment=${this.activeSegment}, maxSegment=${Math.round(this.maxSegmentBytes / (1024 * 1024))}MB, groupCommit=${this.groupCommitMs}ms)`,
    );
  }

  stop(): void {
    this.isStarted = false;
    this.stopRequested = true;
    this.flushPendingWrites();
    if (this.drainImmediate) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  close(): void {
    this.stop();
    if (this.activeFd !== null) {
      try {
        closeSync(this.activeFd);
      } catch {
        // Ignore
      }
      this.activeFd = null;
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

  private appendSideLog(frame: Buffer): void {
    const useRecycle = this.rejectedBytes + frame.length > this.rejectedMaxBytes;
    const targetPath = useRecycle ? this.recycleBinLogPath : this.rejectedLogPath;
    const fd = openSync(targetPath, 'a');
    try {
      writeAllSync(fd, frame);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (useRecycle) {
      this.recycleBinBytes += frame.length;
      this.movedToRecycleBinTotal++;
      metrics.recordSpoolMovedToRecycleBin();
    } else {
      this.rejectedBytes += frame.length;
    }
  }

  async drainOnce(maxRecords = 500): Promise<{ drained: number; rejected: number; pending_bytes: number }> {
    if (this.isDraining || this.recoveryHalted) {
      return { drained: 0, rejected: 0, pending_bytes: this.computePendingBytes() };
    }
    this.isDraining = true;
    let drained = 0;
    let rejected = 0;

    try {
      const segments = Array.from(this.segmentSizes.keys()).sort((a, b) => a - b);
      let processed = 0;

      for (const seg of segments) {
        if (this.stopRequested || processed >= maxRecords) break;

        const filePath = this.segmentPath(seg);
        if (!existsSync(filePath)) {
          this.segmentSizes.delete(seg);
          continue;
        }

        if (seg < this.checkpoint.segment) {
          if (seg < this.activeSegment) {
            this.retireSegment(seg);
          }
          continue;
        }

        let liveSize = this.getLiveSegmentSize(seg, filePath);
        let pos = seg === this.checkpoint.segment ? this.checkpoint.offset : 0;

        if (pos >= liveSize) {
          if (seg < this.activeSegment) {
            this.retireSegment(seg);
          }
          continue;
        }

        const fd = openSync(filePath, 'r');
        const header = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES);
        try {
          while (!this.stopRequested && processed < maxRecords) {
            // Always refresh live segment size so appends committed during an await are never skipped
            liveSize = this.getLiveSegmentSize(seg, filePath);
            if (pos >= liveSize) break;
            if (liveSize - pos < WAL_FRAME_HEADER_BYTES) break;
            readFullySync(fd, header, pos);
            const payloadLen = header.readUInt32BE(0);
            if (payloadLen === 0 || payloadLen > WAL_MAX_RECORD_BYTES) {
              const detail = `Corrupted WAL frame length ${payloadLen} in ${formatSegmentFilename(seg)}@${pos}; halting drain.`;
              this.corruptionEvents.push({ segment: seg, offset: pos, reason: 'invalid_frame_length', detail });
              this.recoveryHalted = true;
              this.lastDrainError = detail;
              return { drained, rejected, pending_bytes: this.computePendingBytes() };
            }
            const frameLen = WAL_FRAME_HEADER_BYTES + payloadLen;
            if (pos + frameLen > liveSize) break;

            const frameBuf = Buffer.allocUnsafe(frameLen);
            readFullySync(fd, frameBuf, pos);

            let envelope: SpoolEnvelope;
            try {
              const payload = verifyWalFrame(frameBuf);
              envelope = JSON.parse(payload.toString('utf8')) as SpoolEnvelope;
            } catch (corruptErr) {
              const nextPos = pos + frameLen;
              const framingTrustworthy = nextPos < liveSize && this.hasValidFrameAt(fd, nextPos, liveSize);
              if (!framingTrustworthy) {
                const detail = `Ambiguous corrupted WAL frame in ${formatSegmentFilename(seg)}@${pos}: ${(corruptErr as Error).message}; halting drain.`;
                this.corruptionEvents.push({ segment: seg, offset: pos, reason: 'tail_checksum_mismatch', detail });
                this.recoveryHalted = true;
                this.lastDrainError = detail;
                return { drained, rejected, pending_bytes: this.computePendingBytes() };
              }
              this.appendSideLog(frameBuf);
              rejected++;
              this.rejectedTotal++;
              this.lastDrainError = `Quarantined corrupted WAL frame in ${formatSegmentFilename(seg)}@${pos}: ${(corruptErr as Error).message}`;
              pos += frameLen;
              this.persistCheckpoint({ segment: seg, offset: pos });
              processed++;
              continue;
            }

            try {
              const outcome = await this.handler(envelope);
              if (outcome === 'rejected') {
                this.appendSideLog(frameBuf);
                rejected++;
                this.rejectedTotal++;
              } else {
                drained++;
                this.drainedTotal++;
              }
              pos += frameLen;
              this.persistCheckpoint({ segment: seg, offset: pos });
              this.consecutiveFailures = 0;
              this.lastDrainError = null;
              this.lastDrainAt = new Date().toISOString();
              processed++;
            } catch (dbErr) {
              this.consecutiveFailures++;
              this.lastDrainError = (dbErr as Error).message;
              this.scheduleRetry();
              return { drained, rejected, pending_bytes: this.computePendingBytes() };
            }
          }
        } finally {
          closeSync(fd);
        }

        // Recheck live size AND sealed status right before retiring
        liveSize = this.getLiveSegmentSize(seg, filePath);
        if (pos >= liveSize && seg < this.activeSegment) {
          this.retireSegment(seg);
        }
      }

      const pendingBytes = this.computePendingBytes();
      if (pendingBytes > 0 && this.isStarted && !this.stopRequested && !this.retryTimer) {
        this.scheduleDrain();
      }
      return { drained, rejected, pending_bytes: pendingBytes };
    } finally {
      this.isDraining = false;
    }
  }

  private getLiveSegmentSize(segment: number, filePath: string): number {
    const tracked = this.segmentSizes.get(segment) ?? 0;
    const disk = existsSync(filePath) ? statSync(filePath).size : 0;
    const live = Math.max(tracked, disk);
    if (existsSync(filePath)) {
      this.segmentSizes.set(segment, live);
    }
    return live;
  }

  private retireSegment(segment: number): boolean {
    if (segment >= this.activeSegment) {
      return false;
    }
    const filePath = this.segmentPath(segment);
    if (!existsSync(filePath)) {
      this.segmentSizes.delete(segment);
      return false;
    }

    const liveSize = statSync(filePath).size;
    // Refuse to retire if checkpoint has not reached the live end of this sealed segment
    if (
      this.checkpoint.segment < segment ||
      (this.checkpoint.segment === segment && this.checkpoint.offset < liveSize)
    ) {
      this.segmentSizes.set(segment, liveSize);
      return false;
    }

    if (this.checkpoint.segment <= segment) {
      this.persistCheckpoint({ segment: segment + 1, offset: 0 });
    }
    try {
      unlinkSync(filePath);
    } catch {
      // Ignore; checkpoint already advanced past this sealed segment
    }
    this.segmentSizes.delete(segment);
    return true;
  }

  private computePendingBytes(): number {
    let total = 0;
    for (const [seg, size] of this.segmentSizes.entries()) {
      if (seg < this.checkpoint.segment) continue;
      if (seg === this.checkpoint.segment) {
        total += Math.max(0, size - this.checkpoint.offset);
      } else {
        total += size;
      }
    }
    return total;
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
    if (!workspace) return 'rejected';

    const sourceRes = await db.query<Source>(
      'SELECT * FROM sources WHERE workspace_id = $1 AND name = $2 AND active = 1',
      [workspace.id, envelope.source_name],
    );
    const source = sourceRes.rows[0];
    if (!source) return 'rejected';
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

      if ((evInsert.rowCount ?? 0) === 0) return false;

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
      if (deliveryCount > 0) deliveryEvents.emit('queue:wake');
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
      await notifyDashboardEventNew(getPool(), workspace.slug);
    }

    return 'accepted';
  }

  getStatus(): WalStatus {
    const capacity = this.evaluateDiskPressure(0);
    const pendingBytes = this.computePendingBytes();
    if (pendingBytes === 0 && this.queuedWriteBytes === 0) {
      this.oldestPendingAtMs = null;
    }
    const oldestAgeMs =
      pendingBytes > 0 && this.oldestPendingAtMs !== null
        ? Math.max(0, Date.now() - this.oldestPendingAtMs)
        : null;

    const warnings: string[] = [];
    if (this.recoveryHalted) {
      warnings.push('WAL recovery is halted due to ambiguous corruption; inspect corruption_events.');
    }
    if (capacity.pressure === 'critical') {
      warnings.push(
        `WAL disk free space is CRITICAL (${capacity.availableBytes ?? 0}B available, reserve ${this.freeSpaceCriticalBytes}B). Refusing new writes with HTTP 503.`,
      );
    } else if (capacity.pressure === 'warning') {
      warnings.push(
        `WAL disk free space is low (${capacity.availableBytes ?? 0}B available, warn threshold ${this.freeSpaceWarnBytes}B).`,
      );
    }
    if (this.recycleBinBytes > 0) {
      warnings.push(`WAL recycle-bin.log contains ${this.recycleBinBytes}B of preserved payloads.`);
    }

    return {
      wal_dir: this.walDir,
      active_segment: this.activeSegment,
      active_segment_bytes: this.activeSegmentBytes,
      segment_count: this.segmentSizes.size,
      checkpoint: { ...this.checkpoint },
      pending_bytes: pendingBytes,
      rejected_bytes: this.rejectedBytes,
      recycle_bin_bytes: this.recycleBinBytes,
      recycle_bin_non_empty: this.recycleBinBytes > 0,
      written_total: this.writtenTotal,
      drained_total: this.drainedTotal,
      rejected_total: this.rejectedTotal,
      moved_to_recycle_bin_total: this.movedToRecycleBinTotal,
      group_commit_ms: this.groupCommitMs,
      fsync_batches_total: this.fsyncBatchesTotal,
      draining: this.isDraining,
      recovery_halted: this.recoveryHalted,
      corruption_events: [...this.corruptionEvents],
      disk_pressure: capacity.pressure,
      available_bytes: capacity.availableBytes,
      queued_write_bytes: this.queuedWriteBytes,
      free_space_warn_bytes: this.freeSpaceWarnBytes,
      free_space_critical_bytes: this.freeSpaceCriticalBytes,
      oldest_pending_age_ms: oldestAgeMs,
      write_failures_total: this.writeFailuresTotal,
      warnings,
      last_drain_at: this.lastDrainAt,
      last_drain_error: this.lastDrainError,
    };
  }
}

export interface WalDiskSnapshot {
  present: boolean;
  wal_dir: string;
  segment_count: number;
  pending_bytes: number;
  rejected_bytes: number;
  recycle_bin_bytes: number;
  recycle_bin_non_empty: boolean;
  checkpoint_segment: number;
  checkpoint_offset: number;
  available_bytes: number | null;
  disk_pressure: WalDiskPressure | 'unknown';
}

/**
 * Read-only WAL directory snapshot for Prometheus.
 * Does not create the directory, open segments for write, or recover tails.
 */
export function inspectWalDirectory(walDir = process.env.WAL_DIR || './data/wal'): WalDiskSnapshot {
  const resolved = resolve(walDir);
  const empty: WalDiskSnapshot = {
    present: false,
    wal_dir: resolved,
    segment_count: 0,
    pending_bytes: 0,
    rejected_bytes: 0,
    recycle_bin_bytes: 0,
    recycle_bin_non_empty: false,
    checkpoint_segment: 0,
    checkpoint_offset: 0,
    available_bytes: null,
    disk_pressure: 'unknown',
  };

  if (!existsSync(resolved)) {
    return empty;
  }

  const segments: number[] = [];
  const sizes = new Map<number, number>();
  for (const file of readdirSync(resolved)) {
    const match = SEGMENT_FILE_REGEX.exec(file);
    if (!match) continue;
    const segment = Number.parseInt(match[1], 10);
    segments.push(segment);
    sizes.set(segment, statSync(join(resolved, formatSegmentFilename(segment))).size);
  }
  segments.sort((a, b) => a - b);

  let checkpoint: WalCheckpoint = { segment: 1, offset: 0 };
  const checkpointPath = join(resolved, 'wal.checkpoint');
  if (existsSync(checkpointPath)) {
    try {
      const parsed = JSON.parse(readFileSync(checkpointPath, 'utf8')) as Partial<WalCheckpoint>;
      const segment = Number(parsed.segment);
      const offset = Number(parsed.offset);
      if (Number.isInteger(segment) && segment >= 1 && Number.isInteger(offset) && offset >= 0) {
        checkpoint = { segment, offset };
      }
    } catch {
      // Keep the default checkpoint when the file is unreadable.
    }
  }
  if (segments.length > 0 && checkpoint.segment < segments[0]) {
    checkpoint = { segment: segments[0], offset: 0 };
  }

  let pendingBytes = 0;
  for (const [segment, size] of sizes.entries()) {
    if (segment < checkpoint.segment) continue;
    if (segment === checkpoint.segment) {
      pendingBytes += Math.max(0, size - checkpoint.offset);
    } else {
      pendingBytes += size;
    }
  }

  const rejectedPath = join(resolved, 'rejected.log');
  const recyclePath = join(resolved, 'recycle-bin.log');
  const rejectedBytes = existsSync(rejectedPath) ? statSync(rejectedPath).size : 0;
  const recycleBinBytes = existsSync(recyclePath) ? statSync(recyclePath).size : 0;
  const availableBytes = readFilesystemFreeBytes(resolved);
  const warnBytes = parseNonNegativeEnv('WAL_FREE_SPACE_WARN_BYTES', WAL_DEFAULT_FREE_WARN_BYTES);
  const criticalBytes = parseNonNegativeEnv('WAL_FREE_SPACE_CRITICAL_BYTES', WAL_DEFAULT_FREE_CRITICAL_BYTES);

  let diskPressure: WalDiskPressure | 'unknown' = 'unknown';
  if (availableBytes !== null) {
    if (availableBytes <= criticalBytes) diskPressure = 'critical';
    else if (availableBytes <= warnBytes) diskPressure = 'warning';
    else diskPressure = 'ok';
  }

  return {
    present: true,
    wal_dir: resolved,
    segment_count: segments.length,
    pending_bytes: pendingBytes,
    rejected_bytes: rejectedBytes,
    recycle_bin_bytes: recycleBinBytes,
    recycle_bin_non_empty: recycleBinBytes > 0,
    checkpoint_segment: checkpoint.segment,
    checkpoint_offset: checkpoint.offset,
    available_bytes: availableBytes,
    disk_pressure: diskPressure,
  };
}

function readFilesystemFreeBytes(dirPath: string): number | null {
  try {
    const stats = statfsSync(dirPath);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

function writeAllSync(
  fd: number,
  buf: Buffer,
  position?: number,
  writeFn: typeof writeSync = writeSync,
): void {
  let written = 0;
  while (written < buf.length) {
    const n = writeFn(fd, buf, written, buf.length - written, position !== undefined ? position + written : undefined);
    if (n <= 0) {
      throw new Error(`Short WAL write: wrote ${written} of ${buf.length} bytes`);
    }
    written += n;
  }
}

function readFullySync(fd: number, target: Buffer, position: number): void {
  let read = 0;
  while (read < target.length) {
    const n = readSync(fd, target, read, target.length - read, position + read);
    if (n === 0) break;
    read += n;
  }
}

function parsePositiveEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
