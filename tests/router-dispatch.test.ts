import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  deliveryExcludedByDecisions,
  dispatchEventDeliveries,
  endpointMatchesSelector,
  filterRoutesByDecisions,
} from '../src/delivery/router-dispatch.js';
import { computeDecisionEligibleAt } from '../src/routing.js';
import type { RouteMatch } from '../src/routing.js';

const NOW = '2026-12-22T12:00:00.000Z';

function route(overrides: Partial<RouteMatch> = {}): RouteMatch {
  return {
    router_id: 'rtr_1',
    router_name: 'orders',
    router_event_filter: null,
    router_transform_script: null,
    endpoint_id: 'ep_orders',
    endpoint_name: 'orders-receiver',
    endpoint_url: 'https://example.test/orders',
    endpoint_dynamic: 0,
    endpoint_event_filter: null,
    initial_delay_ms: 0,
    ...overrides,
  };
}

describe('Router transform decisions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('matches include/exclude selectors by endpoint id, name, or url', () => {
    const orders = route();
    expect(endpointMatchesSelector(orders, 'ep_orders')).toBe(true);
    expect(endpointMatchesSelector(orders, 'Orders-Receiver')).toBe(true);
    expect(endpointMatchesSelector(orders, 'https://example.test/orders')).toBe(true);
    expect(endpointMatchesSelector(orders, 'audit')).toBe(false);
  });

  it('applies include then exclude and can drop a claimed delivery', () => {
    const routes = [
      route(),
      route({
        endpoint_id: 'ep_audit',
        endpoint_name: 'audit',
        endpoint_url: 'https://example.test/audit',
      }),
    ];
    const selected = filterRoutesByDecisions(routes, {
      drop: false,
      include_endpoints: ['orders-receiver', 'audit'],
      exclude_endpoints: ['audit'],
    });
    expect(selected.map((item) => item.endpoint_id)).toEqual(['ep_orders']);
    expect(
      deliveryExcludedByDecisions(routes[1], {
        drop: false,
        include_endpoints: ['orders-receiver'],
      }),
    ).toBe(true);
  });

  it('adds delay_ms to the endpoint initial delay and honors a later defer_until', () => {
    expect(computeDecisionEligibleAt(NOW, 1000, 2000, null)).toBe('2026-12-22T12:00:03.000Z');
    expect(computeDecisionEligibleAt(NOW, 0, 0, '2026-12-22T12:05:00.000Z')).toBe(
      '2026-12-22T12:05:00.000Z',
    );
    expect(computeDecisionEligibleAt(NOW, 0, 1000, '2026-12-22T11:00:00.000Z')).toBe(
      '2026-12-22T12:00:01.000Z',
    );
  });

  it('runs the router transform once, stores the body, and skips excluded endpoints', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const ids = await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_1',
        routes: [
          route({
            router_transform_script: `return {
              payload: { ...payload, routed: true },
              decisions: { include_endpoints: ['orders-receiver'], delay_ms: 4000, max_retries: 2 }
            };`,
          }),
          route({
            endpoint_id: 'ep_audit',
            endpoint_name: 'audit',
            endpoint_url: 'https://example.test/audit',
            router_transform_script: `return {
              payload: { ...payload, routed: true },
              decisions: { include_endpoints: ['orders-receiver'], delay_ms: 4000, max_retries: 2 }
            };`,
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ord_1' }),
      },
    );

    expect(ids).toHaveLength(1);
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert).toBeTruthy();
    expect(insert![1][3]).toBe('ep_orders');
    expect(insert![1][5]).toBe('2026-12-22T12:00:04.000Z');
    expect(insert![1][8]).toBe(2);
    expect(JSON.parse(insert![1][9])).toEqual({ id: 'ord_1', routed: true });
  });

  it('stores an authenticated router transform dynamic URL on the delivery', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_dynamic',
        routes: [
          route({
            endpoint_dynamic: 1,
            router_transform_script: `return {
              payload,
              decisions: { endpoint_urls: { ep_orders: 'https://tenant.example.test/orders' } }
            };`,
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ord_1' }),
        authTokenValid: true,
      },
    );

    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert?.[1][12]).toBe('https://tenant.example.test/orders');
  });

  it('rejects dynamic URL decisions from unauthenticated router transforms', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_unauth_dynamic',
        routes: [
          route({
            endpoint_dynamic: 1,
            router_transform_script: `return {
              payload,
              decisions: { endpoint_urls: { ep_orders: 'https://tenant.example.test/orders' } }
            };`,
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ord_1' }),
      },
    );

    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert?.[1][4]).toBe('transform_failed');
    expect(insert?.[1][12]).toBeNull();
  });

  it('creates dead deliveries for drop and duplicate dedupe keys', async () => {
    const query = vi.fn(async (sql: string) => {
      if (String(sql).includes('INSERT INTO router_dedupe_keys')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 1 };
    });

    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_drop',
        routes: [
          route({
            router_transform_script: `return { payload, decisions: { drop: true, reason: 'unpaid' } };`,
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        body: '{}',
      },
    );
    const dropInsert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(dropInsert![1][4]).toBe('dead');
    expect(String(dropInsert![1][6])).toContain('unpaid');

    query.mockClear();
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_dup',
        routes: [
          route({
            router_transform_script: `return { payload, decisions: { dedupe_key: 'ord_1' } };`,
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        body: '{}',
      },
    );
    const dupInsert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(dupInsert![1][4]).toBe('dead');
    expect(String(dupInsert![1][6])).toContain('dedupe_key');
  });

  it('parks router transform failures by default and preserves receipt-time eligibility', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_park',
        routes: [
          route({
            initial_delay_ms: 5000,
            router_transform_script: 'throw new Error("boom");',
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        body: '{}',
      },
    );
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert![1][4]).toBe('transform_failed');
    expect(insert![1][5]).toBe('2026-12-22T12:00:05.000Z');
    expect(insert![1][7]).toBeNull();
    expect(String(insert![1][6])).toContain('router transform error');
    expect(insert![1][13]).toBe('router');
  });

  it('passes through a failed router transform when the policy is passthrough', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_pass',
        routes: [
          route({
            router_transform_script: 'throw new Error("boom");',
            router_transform_failure_policy: 'passthrough',
          }),
        ],
        receivedAt: NOW,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: { 'content-type': 'application/json' },
        body: '{"id":"ord_1"}',
      },
    );
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert![1][4]).toBe('pending');
    expect(insert![1][9]).toBe('{"id":"ord_1"}');
    expect(JSON.parse(insert![1][10])).toEqual({ 'content-type': 'application/json' });
  });

  it('skips delay and dedupe on immediate replay', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ dedupe_key: 'ord_1' }], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_replay',
        routes: [
          route({
            initial_delay_ms: 5000,
            router_transform_script: `return { payload, decisions: { delay_ms: 4000, dedupe_key: 'ord_1' } };`,
          }),
        ],
        receivedAt: NOW,
        immediate: true,
        skipDedupe: true,
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        body: '{}',
      },
    );

    expect(query.mock.calls.some(([sql]) => String(sql).includes('router_dedupe_keys'))).toBe(false);
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insert![1][4]).toBe('pending');
    expect(insert![1][5]).toBeNull();
  });
});
