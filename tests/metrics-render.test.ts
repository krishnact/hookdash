import { describe, expect, it } from 'vitest';
import { renderPrometheusMetrics } from '../src/metrics.js';

describe('Prometheus metrics rendering', () => {
  it('includes queue, spool, and WAL gauges', async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes('FROM deliveries GROUP BY status')) {
          return {
            rows: [
              { status: 'success', count: '4' },
              { status: 'transform_failed', count: '2' },
              { status: 'pending', count: '3' },
            ],
          };
        }
        if (sql.includes('events_stored')) {
          return {
            rows: [{
              events_stored: '9',
              events_today: '5',
              active_sources: '2',
              active_endpoints: '2',
              active_routers: '1',
              open_circuits: '1',
            }],
          };
        }
        if (sql.includes('total_queued')) {
          return {
            rows: [{
              total_queued: '3',
              due_now: '1',
              deferred_future: '1',
              blocked_endpoint_inactive: '1',
              blocked_circuit_open: '0',
              orphaned_endpoint: '0',
              oldest_queued_age_seconds: '42.2',
            }],
          };
        }
        if (sql.includes('worker_heartbeats')) {
          return { rows: [{ pods: '2', in_flight: '3' }] };
        }
        if (sql.includes('FROM settings')) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    } as any;

    const body = await renderPrometheusMetrics({
      db,
      inFlightCount: 1,
      dbSizeBytes: 1024,
      redisConnected: true,
      spool: {
        pendingFiles: 7,
        rejectedFiles: 1,
        recycleBinFiles: 0,
        movedToRecycleBinTotal: 0,
        warning: false,
        countsApproximate: false,
        oldestPendingAgeMs: 1500,
        draining: false,
        writtenTotal: 10,
        drainedTotal: 3,
        rejectedTotal: 1,
      },
      wal: {
        present: true,
        wal_dir: '/app/wal',
        segment_count: 2,
        pending_bytes: 4096,
        rejected_bytes: 128,
        recycle_bin_bytes: 0,
        recycle_bin_non_empty: false,
        checkpoint_segment: 1,
        checkpoint_offset: 64,
        available_bytes: 1_000_000,
        disk_pressure: 'ok',
      },
    });

    expect(body).toContain('hookrelay_queue_deliveries{status="transform_failed"} 2');
    expect(body).toContain('hookrelay_queue_queued 3');
    expect(body).toContain('hookrelay_queue_due 1');
    expect(body).toContain('hookrelay_queue_deferred 1');
    expect(body).toContain('hookrelay_queue_blocked_inactive 1');
    expect(body).toContain('hookrelay_queue_oldest_age_seconds 42');
    expect(body).toContain('hookrelay_events_today 5');
    expect(body).toContain('hookrelay_worker_pods 2');
    expect(body).toContain('hookrelay_workers_in_flight 3');
    expect(body).toContain('hookrelay_spool_pending_files 7');
    expect(body).toContain('hookrelay_spool_written_total 10');
    expect(body).toContain('hookrelay_wal_present 1');
    expect(body).toContain('hookrelay_wal_pending_bytes 4096');
    expect(body).toContain('hookrelay_wal_segment_count 2');
  });
});
