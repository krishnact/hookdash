import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_DELIVERY_SETTINGS } from '../src/delivery/settings.js';

const mockTxQuery = vi.fn();
const mockPoolQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  getPool: () => ({ query: mockPoolQuery }),
  resolveDatabaseUrl: () => 'postgres://localhost:5432/hookrelay',
  withTransaction: async (fn: (client: { query: typeof mockTxQuery }) => Promise<unknown>) =>
    fn({ query: mockTxQuery }),
}));

import { DeliveryWorker } from '../src/delivery/worker.js';
import type { HookRelayConfig } from '../src/types/index.js';

function makeConfig(): HookRelayConfig {
  return {
    server: { port: 9090, host: '127.0.0.1' },
    database: { url: 'postgres://localhost:5432/hookrelay', pool_size: 10 },
    delivery: { ...DEFAULT_DELIVERY_SETTINGS, concurrency: 10 },
    redis: { key_prefix: 'hookrelay:rl' },
    retention: {
      enabled: true,
      retention_days: 30,
      keep_dead_letter: true,
      cleanup_interval_minutes: 60,
      batch_size: 500,
    },
    sources: [],
  };
}

describe('per-endpoint queue drain policy (fifo | lifo | random)', () => {
  beforeEach(() => {
    mockTxQuery.mockReset();
    mockPoolQuery.mockReset();
    mockTxQuery.mockResolvedValue({ rows: [] });
  });

  it('orders deliveries inside PostgreSQL per endpoint policy with fair round-robin', async () => {
    const worker = new DeliveryWorker(makeConfig());
    await worker.dispatchQueue(DEFAULT_DELIVERY_SETTINGS);

    const [sql] = mockTxQuery.mock.calls[0];
    expect(sql).toContain('ROW_NUMBER() OVER');
    expect(sql).toContain('PARTITION BY d.endpoint_id');
    expect(sql).toContain("CASE WHEN e.drain_policy = 'fifo' THEN COALESCE(d.next_retry_at, d.created_at) END ASC");
    expect(sql).toContain("CASE WHEN e.drain_policy = 'lifo' THEN COALESCE(d.next_retry_at, d.created_at) END DESC");
    expect(sql).toContain("CASE WHEN e.drain_policy = 'random' THEN random() END ASC");
    expect(sql).toContain('ORDER BY r.rn ASC');
    expect(sql).toContain('FOR UPDATE OF d SKIP LOCKED');
  });
});
