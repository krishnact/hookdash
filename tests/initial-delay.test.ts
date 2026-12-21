import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  computeFirstEligibleAt,
  firstEligibleDueSql,
  isQueuedDeliveryDue,
  MAX_INITIAL_DELAY_MS,
  retryBackoffDueSql,
} from '../src/delivery/delay.js';
import { DeliveryWorker } from '../src/delivery/worker.js';

const mockQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  getPool: () => ({ query: mockQuery }),
  resolveDatabaseUrl: () => 'postgres://test:test@localhost:5432/test',
  withTransaction: async (fn: (client: { query: typeof mockQuery }) => Promise<unknown>) =>
    fn({ query: mockQuery }),
}));

const NOW = '2026-12-21T12:00:00.000Z';

describe('Per-endpoint initial delivery delay (#10)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    mockQuery.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns null for zero/unset delay (immediate delivery)', () => {
    expect(computeFirstEligibleAt(NOW, 0)).toBeNull();
    expect(computeFirstEligibleAt(NOW, null)).toBeNull();
    expect(computeFirstEligibleAt(NOW, undefined)).toBeNull();
    expect(
      isQueuedDeliveryDue({ status: 'pending', first_eligible_at: null, next_retry_at: null }),
    ).toBe(true);
  });

  it('computes a 30s first-eligible timestamp from receipt time and keeps it across restart', () => {
    const eligible = computeFirstEligibleAt(NOW, 30_000);
    expect(eligible).toBe('2026-12-21T12:00:30.000Z');
    expect(
      isQueuedDeliveryDue({ status: 'pending', first_eligible_at: eligible, next_retry_at: null }),
    ).toBe(false);

    vi.setSystemTime(new Date('2026-12-21T12:00:31.000Z'));
    expect(
      isQueuedDeliveryDue(
        { status: 'pending', first_eligible_at: eligible, next_retry_at: null },
        Date.now(),
      ),
    ).toBe(true);
  });

  it('makes a WAL backlog older than the configured delay immediately due', () => {
    const oldReceipt = '2026-12-21T11:59:00.000Z';
    const eligible = computeFirstEligibleAt(oldReceipt, 30_000);
    expect(eligible).toBe('2026-12-21T11:59:30.000Z');
    expect(
      isQueuedDeliveryDue({ status: 'pending', first_eligible_at: eligible, next_retry_at: null }),
    ).toBe(true);
  });

  it('does not treat a retry backoff as elapsed just because the initial delay has', () => {
    const eligible = computeFirstEligibleAt('2026-12-21T11:59:00.000Z', 30_000);
    expect(
      isQueuedDeliveryDue({
        status: 'pending',
        first_eligible_at: eligible,
        next_retry_at: '2026-12-21T12:05:00.000Z',
      }),
    ).toBe(false);
  });

  it('leaves an already persisted first-eligible timestamp in place when the endpoint delay changes', () => {
    const persisted = computeFirstEligibleAt(NOW, 30_000);
    expect(computeFirstEligibleAt(NOW, 0)).toBeNull();
    expect(persisted).toBe('2026-12-21T12:00:30.000Z');
    expect(
      isQueuedDeliveryDue({ status: 'pending', first_eligible_at: persisted, next_retry_at: null }),
    ).toBe(false);
  });

  it('caps delay at MAX_INITIAL_DELAY_MS (24 hours)', () => {
    const eligible = computeFirstEligibleAt(NOW, MAX_INITIAL_DELAY_MS + 999_999);
    expect(eligible).toBe('2026-12-22T12:00:00.000Z');
  });

  it('excludes future initial delays and retry timers from worker claims', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const baseConfig: any = {
      delivery: {
        poll_interval: 1000,
        concurrency: 5,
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
    const worker = new DeliveryWorker(baseConfig, undefined, 'worker-delay-test');
    await worker.dispatchQueue(baseConfig.delivery);

    const claimSql = String(mockQuery.mock.calls[0][0]);
    expect(claimSql).toContain(firstEligibleDueSql('d', '$1::timestamptz'));
    expect(claimSql).toContain(retryBackoffDueSql('d', '$1::timestamptz'));
    expect(claimSql).toContain('(d.first_eligible_at IS NULL OR d.first_eligible_at <= $1::timestamptz)');
    await worker.stop();
  });
});
