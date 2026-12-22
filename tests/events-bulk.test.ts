import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mockClientQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  withTransaction: async (fn: (client: { query: typeof mockClientQuery }) => Promise<unknown>) =>
    fn({ query: mockClientQuery }),
}));

import { buildEventFilterClause, eventRoutes } from '../src/api/events.js';

describe('events bulk cancel/retry API & filter builder', () => {
  let app: FastifyInstance;
  let forceWakeMock: ReturnType<typeof vi.fn>;
  let dbQuery: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    mockClientQuery.mockReset();
    forceWakeMock = vi.fn().mockResolvedValue({ dispatched: 2, in_flight_count: 2 });
    dbQuery = vi.fn();

    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    app.decorate('forceWakeWorker', forceWakeMock);
    await app.register(eventRoutes, { prefix: '/api/events' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('builds consistent parameterized WHERE clauses for all filters', () => {
    const { whereClause, params } = buildEventFilterClause({
      source: 'stripe',
      event_type: 'invoice.paid',
      status: 'pending',
      search: 'cus_123',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-20T00:00:00Z',
    });

    expect(whereClause).toContain('s.name = $1');
    expect(whereClause).toContain('e.event_type = $2');
    expect(whereClause).toContain('d.status = $3');
    expect(whereClause).toContain('e.received_at >= $4::timestamptz');
    expect(whereClause).toContain('e.received_at <= $5::timestamptz');
    expect(whereClause).toContain('e.body ILIKE $6');
    expect(params).toEqual([
      'stripe',
      'invoice.paid',
      'pending',
      '2026-12-01T00:00:00Z',
      '2026-12-20T00:00:00Z',
      '%cus_123%',
    ]);
  });

  it('supports multi-select sources, endpoints, and statuses in one combined EXISTS subquery', () => {
    const { whereClause, params } = buildEventFilterClause({
      source: 'stripe,github,stripe',
      endpoint_id: ['ep_1', 'ep_2'],
      status: 'failed,dead',
    });

    expect(whereClause).toContain('s.name = ANY($1::text[])');
    expect(whereClause).toContain(
      'EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = e.id AND d.status = ANY($2::text[]) AND d.endpoint_id = ANY($3::text[]))',
    );
    expect(params).toEqual([
      ['stripe', 'github'],
      ['failed', 'dead'],
      ['ep_1', 'ep_2'],
    ]);
  });

  it('validates that bulk endpoints require either ids or all_matching=true', async () => {
    const cancelRes = await app.inject({
      method: 'POST',
      url: '/api/events/bulk/cancel',
      payload: {},
    });
    expect(cancelRes.statusCode).toBe(400);

    const retryRes = await app.inject({
      method: 'POST',
      url: '/api/events/bulk/retry',
      payload: { ids: [] },
    });
    expect(retryRes.statusCode).toBe(400);
  });

  it('cancels matching events across pages (mark_dead) and reports skipped in-flight rows', async () => {
    mockClientQuery
      .mockResolvedValueOnce({ rows: [{ matched_events: 50, skipped_in_flight: 2 }] })
      .mockResolvedValueOnce({
        rowCount: 48,
        rows: [{ event_id: 'evt_1' }, { event_id: 'evt_2' }],
      });

    const res = await app.inject({
      method: 'POST',
      url: '/api/events/bulk/cancel',
      payload: {
        all_matching: true,
        filters: { source: 'stripe', status: 'pending' },
        mode: 'mark_dead',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      success: true,
      mode: 'mark_dead',
      matched_events: 50,
      affected_events: 2,
      affected_deliveries: 48,
      skipped_in_flight: 2,
    });

    const [metaSql, metaParams] = mockClientQuery.mock.calls[0];
    expect(metaSql).toContain('e.workspace_id = $1');
    expect(metaSql).toContain('s.name = $2');
    expect(metaSql).toContain('d.status = $3');
    expect(metaParams).toEqual(['ws_default', 'stripe', 'pending']);

    const [updSql] = mockClientQuery.mock.calls[1];
    expect(updSql).toContain("SET status = 'dead'");
    expect(updSql).toContain("d.locked_at < NOW() - INTERVAL '5 minutes'");
  });

  it('deletes events permanently when mode=delete_events', async () => {
    mockClientQuery.mockResolvedValueOnce({
      rowCount: 2,
      rows: [{ id: 'evt_a' }, { id: 'evt_b' }],
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/events/bulk/cancel',
      payload: {
        ids: ['evt_a', 'evt_b'],
        mode: 'delete_events',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().affected_events).toBe(2);
    expect(mockClientQuery.mock.calls[0][0]).toContain('DELETE FROM events e');
  });

  it('retries selected events immediately, inserts fresh deliveries if needed, and wakes worker', async () => {
    mockClientQuery
      .mockResolvedValueOnce({ rows: [{ count: 3 }] }) // matched count
      .mockResolvedValueOnce({ rowCount: 2, rows: [{ event_id: 'evt_1' }, { event_id: 'evt_2' }] }) // requeue
      .mockResolvedValueOnce({
        rows: [{
          id: 'evt_3',
          source_id: 'src_1',
          event_type: 'order.created',
          body: '{"ok":true}',
          headers: '{}',
          content_type: 'application/json',
          signature_valid: 1,
          received_at: '2026-12-22T00:00:00.000Z',
          source_name: 'orders',
          source_provider: 'generic',
        }],
      }) // events missing a pending delivery
      .mockResolvedValueOnce({
        rows: [{
          router_id: 'rtr_1',
          router_name: 'default',
          router_event_filter: null,
          router_transform_script: null,
          endpoint_id: 'ep_1',
          endpoint_name: 'orders',
          endpoint_url: 'https://example.com/orders',
          endpoint_event_filter: null,
          initial_delay_ms: 5000,
        }],
      }) // resolve routes
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // insert fresh delivery for evt_3
      .mockResolvedValueOnce({ rows: [] }); // pg_notify

    const res = await app.inject({
      method: 'POST',
      url: '/api/events/bulk/retry',
      payload: { ids: ['evt_1', 'evt_2', 'evt_3'] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      success: true,
      matched_events: 3,
      requeued_deliveries: 2,
      created_deliveries: 1,
      total_queued: 3,
    });
    expect(forceWakeMock).toHaveBeenCalledTimes(1);
    expect(mockClientQuery.mock.calls[1][0]).toContain('next_retry_at = NULL');
    expect(mockClientQuery.mock.calls[1][0]).toContain('first_eligible_at = NULL');
    expect(mockClientQuery.mock.calls[2][0]).toContain('NOT EXISTS');
    const insertCall = mockClientQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insertCall?.[0]).toContain('first_eligible_at');
    expect(insertCall?.[1][5]).toBeNull();
    expect(mockClientQuery.mock.calls.at(-1)?.[0]).toContain('pg_notify');
  });

  it('replays immediately and does not re-apply the endpoint initial delay', async () => {
    dbQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'evt_1',
          source_id: 'src_1',
          event_type: 'order.created',
          body: '{"ok":true}',
          headers: '{}',
          content_type: 'application/json',
          signature_valid: 1,
          received_at: '2026-12-22T00:00:00.000Z',
          source_name: 'orders',
          source_provider: 'generic',
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          router_id: 'rtr_1',
          router_name: 'default',
          router_event_filter: null,
          router_transform_script: null,
          endpoint_id: 'ep_delayed',
          endpoint_name: 'delayed',
          endpoint_url: 'https://example.com/delayed',
          endpoint_event_filter: null,
          initial_delay_ms: 5000,
        }],
      });
    mockClientQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const res = await app.inject({
      method: 'POST',
      url: '/api/events/evt_1/replay',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().delivery_ids).toHaveLength(1);
    const insertSql = String(mockClientQuery.mock.calls[0][0]);
    expect(insertSql).toContain('first_eligible_at');
    expect(insertSql).not.toContain('initial_delay_ms');
    expect(mockClientQuery.mock.calls[0][1][5]).toBeNull();
  });
});
