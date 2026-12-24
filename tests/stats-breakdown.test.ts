import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { statsRoutes } from '../src/api/stats.js';

describe('analytics per-source and per-endpoint stats API', () => {
  let app: FastifyInstance;
  let dbQuery: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dbQuery = vi.fn();
    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    await app.register(statsRoutes, { prefix: '/api/stats' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns filtered breakdown stats with 24h sparklines for sources and endpoints', async () => {
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          { id: 'src_1', name: 'stripe', provider: 'stripe', active: 1, has_signing_secret: 1, auth_token_count: 1, rate_limit_count: null, rate_limit_window_sec: null, endpoint_count: 1, total_events: 10, events_today: 5, events_24h: 8, invalid_signatures: 1, last_event_at: new Date().toISOString() },
          { id: 'src_2', name: 'orders', provider: 'generic', active: 1, has_signing_secret: 0, auth_token_count: 0, rate_limit_count: null, rate_limit_window_sec: null, endpoint_count: 0, total_events: 2, events_today: 1, events_24h: 2, invalid_signatures: 0, last_event_at: new Date().toISOString() },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { source_id: 'src_1', total_deliveries: 10, success_count: 9, pending_count: 0, retrying_count: 0, failed_count: 0, dead_count: 1 },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'ep_1', url: 'https://api.test/stripe', source_id: 'src_1', source_name: 'stripe', active: 1, circuit_state: 'closed', drain_policy: 'fifo', max_in_flight: 5, rate_limit_count: null, rate_limit_window_sec: null, batch_size: null, batch_window_ms: null, total_deliveries: 10, deliveries_24h: 8, success_count: 9, pending_count: 0, retrying_count: 0, failed_count: 0, dead_count: 1, last_delivery_at: new Date().toISOString(), last_error: 'HTTP 500' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const res = await app.inject({ method: 'GET', url: '/api/stats/breakdown?search=stripe&type=source' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sources).toHaveLength(1);
    expect(body.sources[0].name).toBe('stripe');
    expect(body.sources[0].success_rate).toBe(90);
    expect(body.sources[0].sparkline_24h).toHaveLength(24);
    expect(body.endpoints).toHaveLength(0);
  });

  it('applies from/to to breakdown queries and returns range-sized sparklines', async () => {
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          { id: 'src_1', name: 'stripe', provider: 'stripe', active: 1, has_signing_secret: 1, auth_token_count: 1, rate_limit_count: null, rate_limit_window_sec: null, endpoint_count: 1, total_events: 4, events_today: 1, events_24h: 4, invalid_signatures: 0, last_event_at: new Date().toISOString() },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'ep_1', url: 'https://api.test/stripe', source_id: 'src_1', source_name: 'stripe', active: 1, circuit_state: 'closed', drain_policy: 'fifo', max_in_flight: 5, rate_limit_count: null, rate_limit_window_sec: null, batch_size: null, batch_window_ms: null, total_deliveries: 4, deliveries_24h: 4, success_count: 4, pending_count: 0, retrying_count: 0, failed_count: 0, dead_count: 0, last_delivery_at: new Date().toISOString(), last_error: null },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const from = '2026-12-16T00:00:00.000Z';
    const to = '2026-12-23T00:00:00.000Z';
    const res = await app.inject({ method: 'GET', url: `/api/stats/breakdown?from=${from}&to=${to}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.bucket).toBe('day');
    expect(body.sources[0].events_24h).toBe(4);
    expect(body.sources[0].sparkline_24h.length).toBeGreaterThan(1);
    expect(body.endpoints[0].deliveries_24h).toBe(4);
    const sourceSql = String(dbQuery.mock.calls[0]?.[0] ?? '');
    expect(sourceSql).toContain('e.received_at >=');
    expect(dbQuery.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([from, to]));
  });

  it('rejects an invalid stats time range', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/stats?from=not-a-date' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/ISO timestamps/);
  });

  it('returns 404 when source or endpoint detail does not exist', async () => {
    dbQuery.mockResolvedValue({ rows: [] });
    const srcRes = await app.inject({ method: 'GET', url: '/api/stats/sources/missing' });
    expect(srcRes.statusCode).toBe(404);
    const epRes = await app.inject({ method: 'GET', url: '/api/stats/endpoints/missing' });
    expect(epRes.statusCode).toBe(404);
  });

  it('applies the shared from/to range to source detail linked endpoint stats', async () => {
    dbQuery
      .mockResolvedValueOnce({
        rows: [{ id: 'src_1', name: 'stripe', provider: 'stripe', active: 1, has_signing_secret: 1, created_at: new Date().toISOString() }],
      })
      .mockResolvedValueOnce({
        rows: [{ total_events: 2, events_24h: 2, invalid_signatures: 0, total_deliveries: 2, success_count: 2, pending_count: 0, retrying_count: 0, failed_count: 0, dead_count: 0 }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 'ep_1', url: 'https://api.test/stripe', name: 'stripe', active: 1, circuit_state: 'closed', total_deliveries: 2, success_count: 2, queued_count: 0, error_count: 0 }],
      })
      .mockResolvedValueOnce({ rows: [] });

    const from = '2026-12-23T00:00:00.000Z';
    const to = '2026-12-23T12:00:00.000Z';
    const res = await app.inject({ method: 'GET', url: `/api/stats/sources/src_1?from=${from}&to=${to}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().endpoints[0].total_deliveries).toBe(2);

    const linkedCall = dbQuery.mock.calls.find((call) => String(call[0]).includes('router_endpoints'));
    expect(linkedCall).toBeTruthy();
    expect(String(linkedCall?.[0])).toContain('e.received_at >=');
    expect(String(linkedCall?.[0])).toContain('e.source_id = $1');
    expect(linkedCall?.[1]).toEqual(expect.arrayContaining(['src_1', from, to]));
  });
});
