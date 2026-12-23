import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import {
  SegmentedWal,
  encodeWalFrame,
  formatSegmentFilename,
  inspectWalDirectory,
  verifyWalFrame,
} from '../src/ingestion/wal.js';
import { SourceTokenCache } from '../src/ingestion/token-cache.js';
import type { SpoolEnvelope } from '../src/ingestion/spool.js';

describe('WAL framing helpers', () => {
  it('encodes and verifies a valid frame', () => {
    const payload = Buffer.from(JSON.stringify({ hello: 'world' }), 'utf8');
    const frame = encodeWalFrame(payload);
    expect(verifyWalFrame(frame).equals(payload)).toBe(true);
  });

  it('formats segment filenames with 6-digit zero padding', () => {
    expect(formatSegmentFilename(1)).toBe('wal-000001.log');
    expect(formatSegmentFilename(42)).toBe('wal-000042.log');
  });

  it('rejects truncated header, length mismatch, and bit-flipped payload', () => {
    expect(() => verifyWalFrame(Buffer.alloc(10))).toThrow(/Truncated WAL frame header/i);

    const payload = Buffer.from('{"ok":true}', 'utf8');
    const frame = encodeWalFrame(payload);

    // Length mismatch
    const shortened = frame.subarray(0, frame.length - 1);
    expect(() => verifyWalFrame(shortened)).toThrow(/length mismatch/i);

    // Single bit flip in payload -> SHA-256 mismatch
    const corrupted = Buffer.from(frame);
    corrupted[corrupted.length - 1] ^= 0x01;
    expect(() => verifyWalFrame(corrupted)).toThrow(/SHA-256 checksum mismatch/i);
  });
});

describe('SegmentedWal', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-wal-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('appends with group-commit fsync and read-back verification', async () => {
    const seen: string[] = [];
    const wal = new SegmentedWal(
      tmpDir,
      async (env: SpoolEnvelope) => {
        seen.push(`${env.source_name}:${Buffer.from(env.body_base64, 'base64').toString('utf8')}`);
        return 'accepted';
      },
      { groupCommitMs: 5, verifyReadBack: true },
    );

    try {
      const results = await Promise.all([
        wal.appendAndVerify({
          sourceName: 'stripe',
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from('{"n":1}'),
        }),
        wal.appendAndVerify({
          sourceName: 'github',
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from('{"n":2}'),
        }),
        wal.appendAndVerify({
          sourceName: 'shopify',
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from('{"n":3}'),
        }),
      ]);

      expect(results).toHaveLength(3);
      expect(results[0].segment).toBe(1);
      expect(results[1].offset).toBeGreaterThan(results[0].offset);

      const statusAfterWrite = wal.getStatus();
      expect(statusAfterWrite.written_total).toBe(3);
      expect(statusAfterWrite.fsync_batches_total).toBe(1);
      expect(statusAfterWrite.pending_bytes).toBeGreaterThan(0);

      const drain = await wal.drainOnce();
      expect(drain.drained).toBe(3);
      expect(drain.rejected).toBe(0);
      expect(drain.pending_bytes).toBe(0);
      expect(seen).toEqual(['stripe:{"n":1}', 'github:{"n":2}', 'shopify:{"n":3}']);
    } finally {
      wal.close();
    }
  });

  it('rotates segments at maxSegmentBytes and retires drained segments', async () => {
    const drainedIds: string[] = [];
    const wal = new SegmentedWal(
      tmpDir,
      async (env: SpoolEnvelope) => {
        drainedIds.push(env.event_id);
        return 'accepted';
      },
      { maxSegmentBytes: 600, groupCommitMs: 0, verifyReadBack: true },
    );

    try {
      for (let i = 0; i < 6; i++) {
        await wal.appendAndVerify({
          eventId: `evt-${i}`,
          sourceName: 'load',
          headers: { 'content-type': 'application/json' },
          rawBody: Buffer.from(JSON.stringify({ idx: i, pad: 'x'.repeat(120) })),
        });
      }

      const beforeDrain = wal.getStatus();
      expect(beforeDrain.segment_count).toBeGreaterThanOrEqual(2);
      expect(existsSync(join(tmpDir, 'wal-000001.log'))).toBe(true);
      expect(existsSync(join(tmpDir, 'wal-000002.log'))).toBe(true);

      const res = await wal.drainOnce();
      expect(res.drained).toBe(6);
      expect(res.pending_bytes).toBe(0);
      expect(drainedIds).toEqual(['evt-0', 'evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);

      // Old rotated segments are unlinked once drained; active segment remains
      expect(existsSync(join(tmpDir, 'wal-000001.log'))).toBe(false);
      expect(wal.getStatus().segment_count).toBe(1);
    } finally {
      wal.close();
    }
  });

  it('truncates incomplete or corrupt tail frames on reopen without losing prior records', async () => {
    const seg1Path = join(tmpDir, 'wal-000001.log');

    const wal1 = new SegmentedWal(tmpDir, async () => 'accepted', {
      groupCommitMs: 0,
      verifyReadBack: true,
    });
    const first = await wal1.appendAndVerify({
      eventId: 'survive-1',
      sourceName: 'stripe',
      headers: {},
      rawBody: Buffer.from('{"ok":1}'),
    });
    const second = await wal1.appendAndVerify({
      eventId: 'survive-2',
      sourceName: 'stripe',
      headers: {},
      rawBody: Buffer.from('{"ok":2}'),
    });
    wal1.close();

    const validSize = statSync(seg1Path).size;
    // Simulate a torn write mid-crash
    appendFileSync(seg1Path, Buffer.from([0x00, 0x00, 0x01, 0x20, 0xde, 0xad, 0xbe, 0xef]));
    expect(statSync(seg1Path).size).toBeGreaterThan(validSize);

    const recovered: string[] = [];
    const wal2 = new SegmentedWal(
      tmpDir,
      async (env) => {
        recovered.push(env.event_id);
        return 'accepted';
      },
      { groupCommitMs: 0 },
    );
    try {
      expect(statSync(seg1Path).size).toBe(validSize);
      const drain = await wal2.drainOnce();
      expect(drain.drained).toBe(2);
      expect(drain.pending_bytes).toBe(0);
      expect(recovered).toEqual([first.eventId, second.eventId]);
    } finally {
      wal2.close();
    }
  });

  it('keeps records durable during PG outage and routes rejected overflow to recycle-bin.log', async () => {
    let pgDown = true;
    const accepted: string[] = [];

    const wal = new SegmentedWal(
      tmpDir,
      async (env) => {
        if (pgDown) throw new Error('ECONNREFUSED: PostgreSQL unavailable');
        if (env.source_name === 'bad-source') return 'rejected';
        accepted.push(env.event_id);
        return 'accepted';
      },
      { groupCommitMs: 0, rejectedMaxBytes: 650 },
    );

    try {
      await wal.appendAndVerify({ eventId: 'ok-1', sourceName: 'stripe', headers: {}, rawBody: Buffer.from('{"a":1}') });
      await wal.appendAndVerify({ eventId: 'rej-1', sourceName: 'bad-source', headers: {}, rawBody: Buffer.from('x'.repeat(200)) });
      await wal.appendAndVerify({ eventId: 'rej-2', sourceName: 'bad-source', headers: {}, rawBody: Buffer.from('y'.repeat(200)) });

      const failedDrain = await wal.drainOnce();
      expect(failedDrain.drained).toBe(0);
      expect(failedDrain.pending_bytes).toBeGreaterThan(0);
      expect(wal.getStatus().last_drain_error).toContain('PostgreSQL unavailable');

      // Recover PG and drain
      pgDown = false;
      const okDrain = await wal.drainOnce();
      expect(okDrain.drained).toBe(1);
      expect(okDrain.rejected).toBe(2);
      expect(okDrain.pending_bytes).toBe(0);
      expect(accepted).toEqual(['ok-1']);

      const status = wal.getStatus();
      expect(status.rejected_bytes).toBeGreaterThan(0);
      expect(status.recycle_bin_bytes).toBeGreaterThan(0);
      expect(status.recycle_bin_non_empty).toBe(true);
      expect(status.moved_to_recycle_bin_total).toBe(1);
      expect(existsSync(wal.rejectedLogPath)).toBe(true);
      expect(existsSync(wal.recycleBinLogPath)).toBe(true);
    } finally {
      wal.close();
    }
  });

  it('does not retire a segment when records are appended and rotated during an in-flight drain (#1)', async () => {
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });
    const firstBarrier = new Promise<void>((r) => { releaseFirst = r; });

    const persisted: string[] = [];
    const wal = new SegmentedWal(
      tmpDir,
      async (env) => {
        if (env.event_id === 'race-1') {
          firstEntered();
          await firstBarrier;
        }
        persisted.push(env.event_id);
        return 'accepted';
      },
      { maxSegmentBytes: 1100, groupCommitMs: 0, verifyReadBack: true },
    );

    try {
      // Write race-1 into segment 1 (~420 bytes, still plenty of room under 1100)
      await wal.appendAndVerify({
        eventId: 'race-1',
        sourceName: 'stripe',
        headers: {},
        rawBody: Buffer.from('{"step":1,"pad":"' + 'a'.repeat(100) + '"}'),
      });

      // Start draining race-1 (pauses inside handler with snapshotted size of segment 1)
      const drainPromise = wal.drainOnce();
      await firstEnteredPromise;

      // Append race-2 to SAME segment 1 (now ~840 bytes <= 1100)
      const r2 = await wal.appendAndVerify({
        eventId: 'race-2',
        sourceName: 'stripe',
        headers: {},
        rawBody: Buffer.from('{"step":2,"pad":"' + 'b'.repeat(100) + '"}'),
      });
      expect(r2.segment).toBe(1);

      // Append race-3 which forces rotation to segment 2 (> 1100 bytes)
      const r3 = await wal.appendAndVerify({
        eventId: 'race-3',
        sourceName: 'stripe',
        headers: {},
        rawBody: Buffer.from('{"step":3,"pad":"' + 'c'.repeat(250) + '"}'),
      });
      expect(r3.segment).toBe(2);

      // Resume drain; keep draining until empty
      releaseFirst();
      await drainPromise;
      await wal.drainOnce();

      expect(persisted).toEqual(['race-1', 'race-2', 'race-3']);
      expect(wal.getStatus().pending_bytes).toBe(0);
    } finally {
      wal.close();
    }
  });

  it('quarantines mid-segment damaged B while preserving file and draining intact A and C (#2)', async () => {
    const seg1Path = join(tmpDir, 'wal-000001.log');
    const wal1 = new SegmentedWal(tmpDir, async () => 'accepted', { groupCommitMs: 0 });
    await wal1.appendAndVerify({ eventId: 'evt-A', sourceName: 's', headers: {}, rawBody: Buffer.from('{"id":"A"}') });
    const bMeta = await wal1.appendAndVerify({ eventId: 'evt-B', sourceName: 's', headers: {}, rawBody: Buffer.from('{"id":"B"}') });
    await wal1.appendAndVerify({ eventId: 'evt-C', sourceName: 's', headers: {}, rawBody: Buffer.from('{"id":"C"}') });
    wal1.close();

    // Corrupt a single byte inside frame B's payload (after its 36-byte header)
    const origSize = statSync(seg1Path).size;
    const raw = readFileSync(seg1Path);
    raw[bMeta.offset + 40] ^= 0xff;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(seg1Path, raw);

    const drained: string[] = [];
    const wal2 = new SegmentedWal(
      tmpDir,
      async (env) => {
        drained.push(env.event_id);
        return 'accepted';
      },
      { groupCommitMs: 0 },
    );
    try {
      // Original file MUST NOT be truncated!
      expect(statSync(seg1Path).size).toBe(origSize);
      const st = wal2.getStatus();
      expect(st.recovery_halted).toBe(false);
      expect(st.corruption_events).toHaveLength(1);
      expect(st.corruption_events[0].segment).toBe(1);
      expect(st.corruption_events[0].offset).toBe(bMeta.offset);
      expect(st.corruption_events[0].reason).toBe('checksum_mismatch_mid_segment');

      const res = await wal2.drainOnce();
      expect(res.drained).toBe(2);
      expect(res.rejected).toBe(1);
      expect(drained).toEqual(['evt-A', 'evt-C']);
      expect(existsSync(wal2.rejectedLogPath)).toBe(true);
    } finally {
      wal2.close();
    }

    // Repeated restart after quarantine must not replay A/B/C
    const replayed: string[] = [];
    const wal3 = new SegmentedWal(
      tmpDir,
      async (env) => {
        replayed.push(env.event_id);
        return 'accepted';
      },
      { groupCommitMs: 0 },
    );
    try {
      const r3 = await wal3.drainOnce();
      expect(r3.drained).toBe(0);
      expect(r3.rejected).toBe(0);
      expect(replayed).toEqual([]);
    } finally {
      wal3.close();
    }
  });

  it('halts and preserves segment on corrupt frame length header without truncating (#2)', async () => {
    const seg1Path = join(tmpDir, 'wal-000001.log');
    const wal1 = new SegmentedWal(tmpDir, async () => 'accepted', { groupCommitMs: 0 });
    await wal1.appendAndVerify({ eventId: 'evt-ok', sourceName: 's', headers: {}, rawBody: Buffer.from('{"ok":1}') });
    wal1.close();

    // Append garbage frame with impossible uint32BE length (0x7fffffff > 16 MB)
    const badLen = Buffer.alloc(40, 0xaa);
    badLen.writeUInt32BE(0x7fffffff, 0);
    appendFileSync(seg1Path, badLen);
    const sizeWithBadLen = statSync(seg1Path).size;

    const wal2 = new SegmentedWal(tmpDir, async () => 'accepted', { groupCommitMs: 0 });
    try {
      expect(statSync(seg1Path).size).toBe(sizeWithBadLen); // NOT truncated!
      const st = wal2.getStatus();
      expect(st.recovery_halted).toBe(true);
      expect(st.corruption_events[0].reason).toBe('invalid_frame_length');
      const res = await wal2.drainOnce();
      expect(res.drained).toBe(0);
    } finally {
      wal2.close();
    }
  });

  it('enforces disk capacity reserve with hysteresis and refuses writes on short write or fsync failure (#5)', async () => {
    let freeBytes = 10_000;
    const walCap = new SegmentedWal(tmpDir, async () => 'accepted', {
      groupCommitMs: 0,
      freeSpaceWarnBytes: 2_000,
      freeSpaceCriticalBytes: 1_000,
      freeSpaceHysteresisBytes: 300,
      getAvailableBytes: () => freeBytes,
    });

    try {
      expect(walCap.getStatus().disk_pressure).toBe('ok');

      // Drop below warn threshold -> warning
      freeBytes = 1_800;
      expect(walCap.getStatus().disk_pressure).toBe('warning');
      expect(walCap.getStatus().warnings.length).toBeGreaterThan(0);

      // Drop below critical -> refuses new write with WalCapacityError (no false 202!)
      freeBytes = 900;
      await expect(
        walCap.appendAndVerify({ sourceName: 's', headers: {}, rawBody: Buffer.from('{"drop":true}') }),
      ).rejects.toThrow(/Insufficient disk space/i);
      expect(walCap.getStatus().write_failures_total).toBe(1);

      // Hysteresis: 1100 is > critical (1000) but < critical + hysteresis (1300) -> STILL critical!
      freeBytes = 1_100;
      expect(walCap.getStatus().disk_pressure).toBe('critical');

      // Clear hysteresis -> recovers to warning, then ok
      freeBytes = 1_500;
      expect(walCap.getStatus().disk_pressure).toBe('warning');
      freeBytes = 5_000;
      expect(walCap.getStatus().disk_pressure).toBe('ok');
    } finally {
      walCap.close();
    }

    // Separate temp dir for short-write + fsync-failure recovery test
    const ioDir = mkdtempSync(join(tmpdir(), 'hookrelay-wal-io-'));
    try {
      let failWrite = false;
      let failFsync = false;
      const realWrite = (await import('node:fs')).writeSync;
      const realFsync = (await import('node:fs')).fsyncSync;
      const persisted: string[] = [];

      const walIo = new SegmentedWal(
        ioDir,
        async (env) => {
          persisted.push(env.event_id);
          return 'accepted';
        },
        {
          groupCommitMs: 0,
          writeSyncFn: ((fd: any, buf: any, off: any, len: any, pos: any) => {
            if (failWrite) return 0; // simulate short/zero write (e.g. ENOSPC)
            return realWrite(fd, buf, off, len, pos);
          }) as any,
          fsyncSyncFn: ((fd: any) => {
            if (failFsync) {
              const e: any = new Error('EIO: fsync failed');
              e.code = 'EIO';
              throw e;
            }
            return realFsync(fd);
          }) as any,
        },
      );

      // Accept first event cleanly
      await walIo.appendAndVerify({ eventId: 'accepted-1', sourceName: 's', headers: {}, rawBody: Buffer.from('{"ok":1}') });

      // Short write must reject and NOT corrupt earlier accepted event
      failWrite = true;
      await expect(
        walIo.appendAndVerify({ eventId: 'failed-short', sourceName: 's', headers: {}, rawBody: Buffer.from('{"ok":2}') }),
      ).rejects.toThrow(/Short WAL write/i);
      failWrite = false;

      // fsync failure must reject and rollback partial bytes
      failFsync = true;
      await expect(
        walIo.appendAndVerify({ eventId: 'failed-fsync', sourceName: 's', headers: {}, rawBody: Buffer.from('{"ok":3}') }),
      ).rejects.toThrow(/fsync failed/i);
      failFsync = false;

      const drain = await walIo.drainOnce();
      expect(drain.drained).toBe(1);
      expect(persisted).toEqual(['accepted-1']);
      expect(walIo.getStatus().write_failures_total).toBe(2);
      walIo.close();
    } finally {
      rmSync(ioDir, { recursive: true, force: true });
    }
  });
});

describe('SourceTokenCache', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-tokencache-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('verifies tokens from PG snapshot and reloads from disk during PG outage', async () => {
    const validToken = 'hr_live_secret_token_123';
    const expiredToken = 'hr_live_expired_token_456';
    const hashOf = (val: string) => createHash('sha256').update(val, 'utf8').digest('hex');

    let failDb = false;
    const mockPool = {
      query: async () => {
        if (failDb) throw new Error('PG down');
        return {
          rows: [
            {
              source_name: 'stripe',
              token_hash: hashOf(validToken),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
            {
              source_name: 'stripe',
              token_hash: hashOf(expiredToken),
              expires_at: new Date(Date.now() - 60_000).toISOString(),
            },
          ],
        };
      },
    } as unknown as Pool;

    const cache1 = new SourceTokenCache(mockPool, tmpDir);
    await cache1.refresh();

    // Verify raw token is NOT stored on disk
    const snapshotRaw = readFileSync(join(tmpDir, 'auth-snapshot.json'), 'utf8');
    expect(snapshotRaw).not.toContain(validToken);
    expect(snapshotRaw).toContain(hashOf(validToken));

    // Open source (no linked tokens) passes
    expect(cache1.verify('open-source', {}).allowed).toBe(true);

    // Simulate PG outage on a fresh instance reading solely from auth-snapshot.json
    failDb = true;
    const cache2 = new SourceTokenCache(mockPool, tmpDir);
    await cache2.refresh(); // catches PG down, preserves disk snapshot

    expect(cache2.verify('stripe', {}).allowed).toBe(false);
    expect(cache2.verify('stripe', { authorization: 'Bearer wrong' }).allowed).toBe(false);
    expect(cache2.verify('stripe', { authorization: `Bearer ${expiredToken}` }).allowed).toBe(false);
    expect(cache2.verify('stripe', { authorization: `Bearer ${validToken}` }).allowed).toBe(true);
    expect(cache2.verify('stripe', { 'x-hookrelay-token': validToken }).allowed).toBe(true);
  });
});

describe('inspectWalDirectory', () => {
  it('returns present=false when the WAL directory does not exist', () => {
    const snapshot = inspectWalDirectory(join(tmpdir(), `hookrelay-missing-wal-${Date.now()}`));
    expect(snapshot.present).toBe(false);
    expect(snapshot.pending_bytes).toBe(0);
  });

  it('reports pending bytes from checkpoint without opening the WAL for write', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-wal-inspect-'));
    const wal = new SegmentedWal(tmpDir, async () => 'accepted');
    try {
      await wal.appendAndVerify({
        sourceName: 'inspect',
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from('{"ok":true}'),
      });
      const snapshot = inspectWalDirectory(tmpDir);
      expect(snapshot.present).toBe(true);
      expect(snapshot.segment_count).toBeGreaterThan(0);
      expect(snapshot.pending_bytes).toBeGreaterThan(0);
    } finally {
      wal.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
