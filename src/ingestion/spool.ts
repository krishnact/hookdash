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
import { opendir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { nanoid } from 'nanoid';
import { getPool, withTransaction } from '../db/connection.js';
import { getProvider } from '../providers/registry.js';
import { parseBodyEventType, matchesEventFilter } from './parser.js';
import type { Endpoint, Source } from '../types/index.js';
import type { EndpointRateLimiter } from '../delivery/rate-limiter.js';
import { deliveryEvents } from '../delivery/worker.js';
import { broadcastSSE } from '../api/sse.js';
import { metrics } from '../metrics.js';

export interface SpoolEnvelope {
  version: 1;
  event_id: string;
  source_name: string;
  headers: Record<string, string>;
  body_base64: string;
  sha256: string;
  received_at: string;
}

export interface SpoolStatus {
  spool_dir: string;
  pending_files: number;
  rejected_files: number;
  oldest_pending_age_ms: number | null;
  draining: boolean;
  written_total: number;
  drained_total: number;
  rejected_total: number;
  last_drain_at: string | null;
  last_drain_error: string | null;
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
  readonly tmpDir: string;

  private seq = 0;
  private isStarted = false;
  private stopRequested = false;
  private isDraining = false;
  private drainImmediate: NodeJS.Immediate | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;

  private writtenTotal = 0;
  private drainedTotal = 0;
  private rejectedTotal = 0;
  private pendingCount = 0;
  private rejectedCount = 0;
  private oldestPendingMtimeMs: number | null = null;
  private countingRejected = false;
  private lastDrainAt: string | null = null;
  private lastDrainError: string | null = null;

  private handler: SpoolDrainHandler;

  constructor(spoolDir?: string, customHandler?: SpoolDrainHandler) {
    this.spoolDir = resolve(spoolDir || process.env.SPOOL_DIR || './data/spool');
    this.pendingDir = join(this.spoolDir, 'pending');
    this.rejectedDir = join(this.spoolDir, 'rejected');
    this.tmpDir = join(this.spoolDir, '.tmp');

    mkdirSync(this.pendingDir, { recursive: true });
    mkdirSync(this.rejectedDir, { recursive: true });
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
   * Synchronously persist an incoming webhook to disk, fsync, atomically promote
   * to pending/, and read it back verifying SHA-256 integrity.
   */
  writeAndVerify(input: {
    eventId?: string;
    sourceName: string;
    headers: Record<string, string>;
    rawBody: Buffer;
  }): { eventId: string; filePath: string; sha256: string; receivedAt: string } {
    const eventId = input.eventId || nanoid();
    const receivedAt = new Date().toISOString();
    const sha256 = createHash('sha256').update(input.rawBody).digest('hex');

    const envelope: SpoolEnvelope = {
      version: 1,
      event_id: eventId,
      source_name: input.sourceName,
      headers: input.headers,
      body_base64: input.rawBody.toString('base64'),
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
    void this.refreshRejectedCountAsync();
    this.scheduleDrain();
    console.log(`[hookdash-spool] Durable disk spool ready at ${this.spoolDir}`);
  }

  /**
   * Stream-count existing rejected spool files asynchronously via `opendir`
   * so startup and `/api/health` never block the event loop or allocate
   * multi-million-entry arrays with `readdirSync`.
   */
  private async refreshRejectedCountAsync(): Promise<void> {
    if (this.countingRejected) return;
    this.countingRejected = true;
    try {
      let count = 0;
      const dir = await opendir(this.rejectedDir);
      for await (const entry of dir) {
        if (entry.name.endsWith('.spool')) {
          count++;
        }
      }
      // Prefer the scanned count unless in-flight rejections already pushed the counter higher
      this.rejectedCount = Math.max(this.rejectedCount, count);
    } catch {
      // Ignore if directory is unavailable
    } finally {
      this.countingRejected = false;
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

  private listPendingFiles(): string[] {
    try {
      return readdirSync(this.pendingDir)
        .filter((f) => f.endsWith('.spool'))
        .sort();
    } catch {
      return [];
    }
  }

  async drainOnce(): Promise<{ drained: number; rejected: number; remaining: number }> {
    if (this.isDraining) {
      return { drained: 0, rejected: 0, remaining: this.listPendingFiles().length };
    }
    this.isDraining = true;

    let drained = 0;
    let rejected = 0;

    try {
      const files = this.listPendingFiles();
      this.pendingCount = files.length;
      if (files.length > 0) {
        try {
          this.oldestPendingMtimeMs = statSync(join(this.pendingDir, files[0])).mtimeMs;
        } catch {
          this.oldestPendingMtimeMs = null;
        }
      } else {
        this.oldestPendingMtimeMs = null;
      }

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
          this.consecutiveFailures++;
          this.lastDrainError = (dbErr as Error).message;
          this.scheduleRetry();
          break;
        }
      }

      const remainingFiles = this.listPendingFiles();
      this.pendingCount = remainingFiles.length;
      if (remainingFiles.length > 0) {
        try {
          this.oldestPendingMtimeMs = statSync(join(this.pendingDir, remainingFiles[0])).mtimeMs;
        } catch {
          this.oldestPendingMtimeMs = null;
        }
      } else {
        this.oldestPendingMtimeMs = null;
      }
      return { drained, rejected, remaining: remainingFiles.length };
    } finally {
      this.isDraining = false;
    }
  }

  private moveToRejected(fullPath: string, filename: string): void {
    this.rejectedCount++;
    try {
      renameSync(fullPath, join(this.rejectedDir, filename));
    } catch {
      try {
        unlinkSync(fullPath);
      } catch {
        // Ignore
      }
    }
  }

  private async defaultDrainToPostgres(envelope: SpoolEnvelope): Promise<'accepted' | 'rejected'> {
    const db = getPool();
    const rawBody = Buffer.from(envelope.body_base64, 'base64');

    const sourceRes = await db.query<Source>(
      'SELECT * FROM sources WHERE name = $1 AND active = 1',
      [envelope.source_name],
    );
    const source = sourceRes.rows[0];
    if (!source) {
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
        `INSERT INTO events (id, source_id, event_type, headers, body, content_type, signature_valid, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          envelope.event_id,
          source.id,
          eventType,
          JSON.stringify(envelope.headers),
          rawBody.toString('utf8'),
          contentType,
          signatureValid === null ? null : signatureValid ? 1 : 0,
          envelope.received_at,
        ],
      );

      // Idempotent guard: already committed in a previous drain attempt
      if ((evInsert.rowCount ?? 0) === 0) {
        return false;
      }

      const epRes = await client.query<Endpoint>(
        'SELECT * FROM endpoints WHERE (source_id = $1 OR source_id IS NULL) AND active = 1',
        [source.id],
      );

      for (const endpoint of epRes.rows) {
        let filterPatterns: string[] | null = null;
        if (endpoint.event_filter) {
          try {
            filterPatterns = JSON.parse(endpoint.event_filter) as string[];
          } catch {
            // Ignore malformed filter JSON
          }
        }
        if (!matchesEventFilter(eventType, filterPatterns)) continue;

        const deliveryId = nanoid();
        await client.query(
          `INSERT INTO deliveries (id, event_id, endpoint_id, status)
           VALUES ($1, $2, $3, 'pending')`,
          [deliveryId, envelope.event_id, endpoint.id],
        );
        deliveryCount++;
      }

      if (deliveryCount > 0) {
        await client.query("SELECT pg_notify('hookdash_queue_wake', $1)", [envelope.event_id]);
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
        source_id: source.id,
        source_name: source.name,
        source_provider: source.provider,
        event_type: eventType,
        delivery_count: deliveryCount,
        received_at: envelope.received_at,
      });
    }

    return 'accepted';
  }

  getStatus(): SpoolStatus {
    const oldestAgeMs =
      this.pendingCount > 0 && this.oldestPendingMtimeMs !== null
        ? Math.max(0, Date.now() - this.oldestPendingMtimeMs)
        : null;

    return {
      spool_dir: this.spoolDir,
      pending_files: this.pendingCount,
      rejected_files: this.rejectedCount,
      oldest_pending_age_ms: oldestAgeMs,
      draining: this.isDraining,
      written_total: this.writtenTotal,
      drained_total: this.drainedTotal,
      rejected_total: this.rejectedTotal,
      last_drain_at: this.lastDrainAt,
      last_drain_error: this.lastDrainError,
    };
  }
}
