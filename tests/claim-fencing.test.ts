import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DeliveryWorker, deliveryEvents } from '../src/delivery/worker.js';

const { deliverHttpMock } = vi.hoisted(() => ({
  deliverHttpMock: vi.fn(async () => ({ statusCode: 200, body: 'ok' })),
}));

vi.mock('../src/delivery/http-client.js', async () => {
  const actual = await vi.importActual<typeof import('../src/delivery/http-client.js')>('../src/delivery/http-client.js');
  return { ...actual, deliverHttp: deliverHttpMock };
});

const mockQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  getPool: () => ({ query: mockQuery }),
  resolveDatabaseUrl: () => 'postgres://test:test@localhost:5432/test',
  withTransaction: async (fn: (client: { query: typeof mockQuery }) => Promise<unknown>) =>
    fn({ query: mockQuery }),
}));

describe('Per-claim delivery fencing tokens (#3)', () => {
  const baseConfig: any = {
    delivery: {
      poll_interval: 1000,
      concurrency: 10,
      default_max_in_flight: 5,
      default_timeout: 5000,
      default_max_retries: 3,
      retry_base_delay_ms: 100,
      retry_max_delay_ms: 1000,
      retry_jitter_factor: 0,
      retry_backoff_multiplier: 2,
      circuit_failure_threshold: 5,
      circuit_cooldown_ms: 60000,
    },
    redis: { key_prefix: 'test:' },
  };

  let emitted: any[] = [];
  const onUpdate = (payload: any) => emitted.push(payload);

  beforeEach(() => {
    mockQuery.mockReset();
    emitted = [];
    deliveryEvents.on('delivery:update', onUpdate);
  });

  afterEach(() => {
    deliveryEvents.off('delivery:update', onUpdate);
    vi.restoreAllMocks();
  });

  it('ignores stale worker completion when reclaimed (even with same workerId) and suppresses notifications', async () => {
    const workerA = new DeliveryWorker(baseConfig, undefined, 'worker-shared-id');
    deliverHttpMock.mockResolvedValue({ statusCode: 500, body: 'fail' });

    // In-memory simulated row state after Worker B already reclaimed with tok-B and succeeded
    const dbRow = { id: 'del_1', status: 'success', lock_token: null as string | null };

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql.includes('SELECT circuit_state')) {
        return { rows: [{ circuit_state: 'closed', circuit_failure_count: 0, circuit_last_failure_at: null }] };
      }
      if (sql.includes('UPDATE endpoints')) return { rowCount: 1, rows: [] };
      if (sql.includes('UPDATE deliveries') && sql.includes('lock_token IS NOT DISTINCT FROM')) {
        const id = params?.[7];
        const tok = params?.[8];
        if (id === dbRow.id && dbRow.lock_token === tok) {
          dbRow.status = params?.[0];
          return { rowCount: 1, rows: [] };
        }
        // Stale token rejected by PostgreSQL WHERE clause!
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });

    await (workerA as any).deliver(
      {
        id: 'del_1',
        event_id: 'evt_1',
        endpoint_id: 'ep_1',
        endpoint_url: 'https://example.test/hook',
        endpoint_headers: null,
        endpoint_timeout: 5000,
        endpoint_connect_timeout: 5000,
        endpoint_max_retries: 3,
        endpoint_transform_script: null,
        event_body: '{"ok":true}',
        event_headers: '{}',
        event_content_type: 'application/json',
        attempts: 0,
        lock_token: 'tok-A-stale',
      },
      baseConfig.delivery,
    );

    // Worker B's success MUST stay intact
    expect(dbRow.status).toBe('success');
    // No misleading delivery:update or pg_notify emitted
    expect(emitted).toHaveLength(0);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('pg_notify'))).toBe(false);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO delivery_attempts'))).toBe(false);
    await workerA.stop();
  });

  it('fences partial stale batches so only rows with matching tokens are updated and notified', async () => {
    const worker = new DeliveryWorker(baseConfig, undefined, 'worker-batch');
    deliverHttpMock.mockResolvedValue({ statusCode: 200, body: 'ok' });

    const rows = new Map<string, { status: string; lock_token: string | null }>([
      ['del_fresh', { status: 'pending', lock_token: 'tok-fresh' }],
      ['del_stale', { status: 'success', lock_token: 'tok-other-worker' }],
    ]);

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (sql.includes('SELECT circuit_state')) {
        return { rows: [{ circuit_state: 'closed', circuit_failure_count: 0, circuit_last_failure_at: null }] };
      }
      if (sql.includes('UPDATE endpoints')) return { rowCount: 1, rows: [] };
      if (sql.includes('UPDATE deliveries') && sql.includes('lock_token IS NOT DISTINCT FROM')) {
        const id = params?.[7];
        const tok = params?.[8];
        const row = rows.get(id);
        if (row && row.lock_token === tok) {
          row.status = params?.[0];
          row.lock_token = null;
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });

    await (worker as any).processBatch(
      [
        {
          id: 'del_fresh',
          event_id: 'evt_1',
          endpoint_id: 'ep_1',
          router_id: 'rtr_1',
          router_name: 'default',
          endpoint_url: 'https://example.test/batch',
          endpoint_headers: null,
          endpoint_timeout: 5000,
          endpoint_connect_timeout: 5000,
          endpoint_max_retries: 3,
          endpoint_rate_limit_count: null,
          endpoint_rate_limit_window_sec: null,
          endpoint_transform_script: null,
          event_body: '{"n":1}',
          event_headers: '{}',
          event_type: 'a',
          event_received_at: new Date().toISOString(),
          source_name: 's',
          attempts: 0,
          lock_token: 'tok-fresh',
        },
        {
          id: 'del_stale',
          event_id: 'evt_2',
          endpoint_id: 'ep_1',
          router_id: 'rtr_1',
          router_name: 'default',
          endpoint_url: 'https://example.test/batch',
          endpoint_headers: null,
          endpoint_timeout: 5000,
          endpoint_connect_timeout: 5000,
          endpoint_max_retries: 3,
          endpoint_rate_limit_count: null,
          endpoint_rate_limit_window_sec: null,
          endpoint_transform_script: null,
          event_body: '{"n":2}',
          event_headers: '{}',
          event_type: 'b',
          event_received_at: new Date().toISOString(),
          source_name: 's',
          attempts: 0,
          lock_token: 'tok-expired',
        },
      ],
      baseConfig.delivery,
    );

    expect(rows.get('del_fresh')?.status).toBe('success');
    expect(rows.get('del_stale')?.lock_token).toBe('tok-other-worker'); // Untouched!
    expect(emitted.map((e) => e.id)).toEqual(['del_fresh']); // Only fresh row notified!
    await worker.stop();
  });

  it('releaseOwnedLocks uses per-row lock tokens instead of worker_id', async () => {
    const worker = new DeliveryWorker(baseConfig, undefined, 'worker-reuse');
    (worker as any).ownedClaimTokens.set('del_1', 'tok-1');
    mockQuery.mockResolvedValue({ rowCount: 1, rows: [] });

    const released = await worker.releaseOwnedLocks();
    expect(released).toBe(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('WHERE id = $1 AND lock_token = $2');
    expect(params).toEqual(['del_1', 'tok-1']);
    await worker.stop();
  });
});
