import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookSpool, type SpoolEnvelope } from '../src/ingestion/spool.js';

describe('WebhookSpool (durable disk WAL)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-spool-test-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes, fsyncs, reads back with SHA-256 verification, and survives simulated DB outage', async () => {
    let dbDown = true;
    const ingested: string[] = [];

    const spool = new WebhookSpool(tmpDir, async (env: SpoolEnvelope) => {
      if (dbDown) {
        throw new Error('ECONNREFUSED: PostgreSQL maintenance');
      }
      ingested.push(`${env.source_name}:${Buffer.from(env.body_base64, 'base64').toString('utf8')}`);
      return 'accepted';
    });

    // Write 2 events while DB is down
    const first = spool.writeAndVerify({
      sourceName: 'stripe',
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from('{"n":1}'),
    });
    const second = spool.writeAndVerify({
      sourceName: 'github',
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from('{"n":2}'),
    });

    expect(existsSync(first.filePath)).toBe(true);
    expect(existsSync(second.filePath)).toBe(true);

    // Drain attempt while DB is down -> keeps BOTH files on disk!
    const failDrain = await spool.drainOnce();
    expect(failDrain.drained).toBe(0);
    expect(failDrain.remaining).toBe(2);
    expect(spool.getStatus().last_drain_error).toContain('PostgreSQL maintenance');

    // DB recovers -> drains both in exact FIFO order and deletes files
    dbDown = false;
    const okDrain = await spool.drainOnce();
    expect(okDrain.drained).toBe(2);
    expect(okDrain.remaining).toBe(0);
    expect(ingested).toEqual(['stripe:{"n":1}', 'github:{"n":2}']);
    expect(existsSync(first.filePath)).toBe(false);
    expect(existsSync(second.filePath)).toBe(false);
  });

  it('moves rejected events to rejected/ without blocking subsequent valid events', async () => {
    const spool = new WebhookSpool(tmpDir, async (env: SpoolEnvelope) => {
      return env.source_name === 'bad' ? 'rejected' : 'accepted';
    });

    spool.writeAndVerify({ sourceName: 'bad', headers: {}, rawBody: Buffer.from('x') });
    spool.writeAndVerify({ sourceName: 'good', headers: {}, rawBody: Buffer.from('y') });

    const res = await spool.drainOnce();
    expect(res.rejected).toBe(1);
    expect(res.drained).toBe(1);
    expect(res.remaining).toBe(0);
    expect(spool.getStatus().rejected_files).toBe(1);
  });

  it('moves over-cap rejected/ files to recycle-bin, keeps warning active, and requires emptyRecycleBin()', async () => {
    const spool = new WebhookSpool(
      tmpDir,
      async () => 'rejected',
      {
        pendingWarnThreshold: 2,
        rejectedWarnThreshold: 2,
        rejectedMaxFiles: 2,
        rejectedRetentionDays: 7,
      },
    );

    spool.writeAndVerify({ sourceName: 'bad', headers: {}, rawBody: Buffer.from('1') });
    spool.writeAndVerify({ sourceName: 'bad', headers: {}, rawBody: Buffer.from('2') });
    expect(spool.getStatus().warning).toBe(true);

    spool.writeAndVerify({ sourceName: 'bad', headers: {}, rawBody: Buffer.from('3') });
    const drainRes = await spool.drainOnce();
    expect(drainRes.rejected).toBe(3);

    const status = spool.getStatus();
    expect(status.rejected_files).toBe(2);
    expect(status.recycle_bin_files).toBe(1);
    expect(status.recycle_bin_non_empty).toBe(true);
    expect(status.moved_to_recycle_bin_total).toBe(1);
    expect(status.warning).toBe(true);
    expect(status.warning_reasons.some((r) => r.includes('Recycle bin'))).toBe(true);

    // Moving rejected -> recycle-bin preserves payloads and keeps warning active
    const moved = await spool.clearRejected();
    expect(moved.moved).toBe(2);
    expect(moved.remaining).toBe(0);
    expect(moved.recycle_bin_files).toBe(3);
    expect(spool.getStatus().rejected_files).toBe(0);
    expect(spool.getStatus().recycle_bin_files).toBe(3);
    expect(spool.getStatus().warning).toBe(true);

    // Explicit emptyRecycleBin() permanently deletes and clears the warning
    const emptied = await spool.emptyRecycleBin();
    expect(emptied.deleted).toBe(3);
    expect(emptied.remaining).toBe(0);
    expect(spool.getStatus().recycle_bin_files).toBe(0);
    expect(spool.getStatus().recycle_bin_non_empty).toBe(false);
    expect(spool.getStatus().warning).toBe(false);
  });

  it('bounds pruneRejectedOnce checks so huge fresh directories never lock clearRejected()', async () => {
    const spool = new WebhookSpool(
      tmpDir,
      async () => 'rejected',
      {
        rejectedMaxFiles: 100,
        rejectedRetentionDays: 7,
      },
    );

    for (let i = 0; i < 6; i++) {
      spool.writeAndVerify({ sourceName: 'bad', headers: {}, rawBody: Buffer.from(String(i)) });
    }
    await spool.drainOnce();

    // Pass maxChecks=3 on 6 fresh files -> stops early instead of scanning all 6
    const pruned = await spool.pruneRejectedOnce(10, 3);
    expect(pruned.moved).toBe(0);
    expect(pruned.more_remaining).toBe(true);

    // clearRejected() runs immediately and moves all 6 into recycle-bin
    const moved = await spool.clearRejected();
    expect(moved.busy).toBeUndefined();
    expect(moved.moved).toBe(6);
    expect(moved.remaining).toBe(0);
    expect(moved.recycle_bin_files).toBe(6);
  });
});
