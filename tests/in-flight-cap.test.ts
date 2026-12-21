import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DEFAULT_DELIVERY_SETTINGS } from '../src/delivery/settings.js';
import { deliverySettingsSchema } from '../src/config/schema.js';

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
    delivery: { ...DEFAULT_DELIVERY_SETTINGS, concurrency: 10, default_max_in_flight: 2 },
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

describe('per-receiver max_in_flight cap', () => {
  beforeEach(() => {
    mockTxQuery.mockReset();
    mockPoolQuery.mockReset();
    mockPoolQuery.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  it('validates default_max_in_flight in deliverySettingsSchema with default 5', () => {
    const parsed = deliverySettingsSchema.parse({});
    expect(parsed.default_max_in_flight).toBe(5);
    expect(deliverySettingsSchema.safeParse({ default_max_in_flight: 0 }).success).toBe(true);
    expect(deliverySettingsSchema.safeParse({ default_max_in_flight: 501 }).success).toBe(false);
  });

  it('caps in-flight requests per slow endpoint, releases excess locks, and excludes saturated endpoints from next SQL claim', async () => {
    const worker = new DeliveryWorker(makeConfig());
    const resolvers: Array<() => void> = [];

    // Stub processDelivery to hang until explicitly resolved (simulates slow receiver)
    vi.spyOn(worker as any, 'processDelivery').mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(() => resolve(true));
        }),
    );

    const makeRow = (id: string, endpointId: string, cap: number | null) => ({
      id,
      event_id: `ev_${id}`,
      endpoint_id: endpointId,
      endpoint_url: `https://${endpointId}.example.com/hook`,
      endpoint_max_in_flight: cap,
      endpoint_batch_size: null,
      endpoint_batch_window_ms: null,
      created_at: new Date().toISOString(),
    });

    // Tick 1: slow endpoint returns 4 due rows (cap=2), fast endpoint returns 1 due row
    mockTxQuery.mockResolvedValueOnce({
      rows: [
        makeRow('s1', 'ep_slow', 2),
        makeRow('s2', 'ep_slow', 2),
        makeRow('s3', 'ep_slow', 2),
        makeRow('s4', 'ep_slow', 2),
        makeRow('f1', 'ep_fast', null),
      ],
    });

    const dispatched = await worker.dispatchQueue({
      ...DEFAULT_DELIVERY_SETTINGS,
      concurrency: 10,
      default_max_in_flight: 2,
    });

    // Only 2 slow + 1 fast should be dispatched; s3 & s4 must have their locks released!
    expect(dispatched).toBe(3);
    expect(worker.getDiagnostics().in_flight_by_endpoint).toEqual({
      ep_slow: 2,
      ep_fast: 1,
    });

    const releaseCall = mockPoolQuery.mock.calls.find(([sql]) =>
      String(sql).includes('locked_by = NULL'),
    );
    expect(releaseCall).toBeTruthy();
    expect(releaseCall![1]).toEqual([['s3', 's4']]);

    // Tick 2: ep_slow is saturated (2/2), so it MUST be passed in the SQL exclusion array!
    mockTxQuery.mockResolvedValueOnce({ rows: [] });
    await worker.dispatchQueue({
      ...DEFAULT_DELIVERY_SETTINGS,
      concurrency: 10,
      default_max_in_flight: 2,
    });

    const [sql, params] = mockTxQuery.mock.calls[1];
    expect(sql).toContain('NOT (d.endpoint_id = ANY($6::text[]))');
    expect(params[5]).toEqual(['ep_slow']);

    // Clean up hanging promises and verify slot counts return to 0
    for (const r of resolvers) r();
    await worker.drain();
    expect(worker.getDiagnostics().in_flight_by_endpoint).toEqual({});
  });
});
