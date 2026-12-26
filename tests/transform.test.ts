import { describe, it, expect } from 'vitest';
import {
  applyTransform,
  parseTransformDecisions,
  resolveDynamicEndpointUrl,
  validateDynamicEndpointUrl,
  getTransformCacheStats,
  invalidateTransformCache,
  invalidateTransformScript,
  scriptReferencesIdentifier,
  validateTransformScript,
} from '../src/delivery/transform.js';

describe('Webhook forwarding transforms', () => {
  it('accepts dynamic HTTP(S) URLs only for dynamic endpoints and authenticated events', () => {
    const decisions = parseTransformDecisions({
      endpoint_urls: { ep_1: 'https://hooks.example.test/tenant/123' },
    });

    expect(resolveDynamicEndpointUrl(decisions, 'ep_1', true, true)).toBe(
      'https://hooks.example.test/tenant/123',
    );
    expect(() => resolveDynamicEndpointUrl(decisions, 'ep_1', false, true)).toThrow(/not marked dynamic/);
    expect(() => resolveDynamicEndpointUrl(decisions, 'ep_1', true, false)).toThrow(/authenticated source/);
  });

  it('rejects unsafe and oversized dynamic URLs', () => {
    expect(() => validateDynamicEndpointUrl('file:///etc/passwd')).toThrow(/HTTP or HTTPS/);
    expect(() => validateDynamicEndpointUrl('https://user:pass@example.test/hook')).toThrow(/credentials/);
    expect(() => validateDynamicEndpointUrl(`https://example.test/${'a'.repeat(2048)}`)).toThrow(/2048/);
  });

  it('reuses compiled scripts and invalidates saved script sources', () => {
    invalidateTransformCache();
    const script = `return { payload: { ...payload, cached: true } };`;
    const initial = getTransformCacheStats();

    expect(validateTransformScript(script)).toBeNull();
    expect(getTransformCacheStats().misses).toBe(initial.misses + 1);

    applyTransform(script, {
      body: '{}',
      headers: {},
      eventType: null,
      sourceName: 'test',
    });
    expect(getTransformCacheStats().hits).toBe(initial.hits + 1);

    invalidateTransformScript(script);
    expect(getTransformCacheStats().entries).toBe(0);

    applyTransform(script, {
      body: '{}',
      headers: {},
      eventType: null,
      sourceName: 'test',
    });
    expect(getTransformCacheStats().misses).toBe(initial.misses + 2);
  });
  it('validates script syntax', () => {
    expect(validateTransformScript('return { payload: { ...payload, ok: true } };')).toBeNull();
    expect(validateTransformScript('return {{{')).not.toBeNull();
  });

  it('transforms payload and mutates headers in sandbox', () => {
    const res = applyTransform(
      `
      headers['X-Custom-Source'] = source_name;
      return {
        payload: {
          event: event_type,
          amount_dollars: payload.amount / 100,
        },
      };
      `,
      {
        body: JSON.stringify({ amount: 4250 }),
        headers: { 'content-type': 'application/json' },
        eventType: 'payment.succeeded',
        sourceName: 'stripe',
      },
    );

    expect(JSON.parse(res.body)).toEqual({
      event: 'payment.succeeded',
      amount_dollars: 42.5,
    });
    expect(res.headers['x-custom-source']).toBe('stripe');
  });

  it('provides Lodash and Day.js inside the transform VM', () => {
    const result = applyTransform(
      `return {
        payload: {
          key: lodash.snakeCase(payload.label),
          day: dayjs(payload.date).format('YYYY-MM-DD'),
          same_key: _.snakeCase(payload.label),
        },
      };`,
      {
        body: JSON.stringify({ label: 'Order Created', date: '2025-02-03' }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'generic',
      },
    );

    expect(JSON.parse(result.body)).toEqual({
      key: 'order_created',
      day: '2025-02-03',
      same_key: 'order_created',
    });
  });

  it('ignores comments and quoted strings when detecting VM libraries', () => {
    expect(scriptReferencesIdentifier('// use _ or dayjs here\nreturn { payload: "_" };', /\b(?:lodash|_)\b/)).toBe(false);
    expect(scriptReferencesIdentifier("return { payload: 'dayjs' };", /\bdayjs\b/)).toBe(false);
    expect(scriptReferencesIdentifier('return { payload: { k: _.snakeCase(payload.a) } };', /\b(?:lodash|_)\b/)).toBe(true);
    expect(scriptReferencesIdentifier('return { payload: `${dayjs(payload.d).year()}` };', /\bdayjs\b/)).toBe(true);
  });

  it('supports returning { payload, headers } wrapper', () => {
    const res = applyTransform(
      `return { payload: { wrapped: true }, headers: { 'x-wrap': '1' } };`,
      {
        body: JSON.stringify({ original: true }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'generic',
      },
    );

    expect(JSON.parse(res.body)).toEqual({ wrapped: true });
    expect(res.headers['x-wrap']).toBe('1');
  });

  it('forwards the original query string unless the transform changes query', () => {
    const unchanged = applyTransform(`return { payload };`, {
      body: JSON.stringify({ ok: true }),
      headers: { 'content-type': 'application/json' },
      query: 'token=a%2Fb&tag=1',
      eventType: null,
      sourceName: 'generic',
    });
    expect(unchanged.query).toBe('token=a%2Fb&tag=1');

    const changed = applyTransform(
      `query.token = 'rotated'; return { payload, query };`,
      {
        body: JSON.stringify({ ok: true }),
        headers: { 'content-type': 'application/json' },
        query: 'token=a%2Fb&tag=1',
        eventType: null,
        sourceName: 'generic',
      },
    );
    expect(changed.query).toBe('token=rotated&tag=1');
  });

  it('enforces 50ms timeout on infinite loops', () => {
    expect(() =>
      applyTransform('while (true) {}', {
        body: '{}',
        headers: {},
        eventType: null,
        sourceName: 'test',
      }),
    ).toThrow();
  });

  it('provides getField and matchField helpers inside the transform sandbox', () => {
    const res = applyTransform(
      `
      return {
        payload: {
          currency: getField('data.object.currency', 'unknown'),
          first_sku: getField('items.0.sku'),
          missing: getField('data.nope', 'fallback'),
          is_usd: matchField('data.object.currency', 'usd'),
          is_big: matchField('data.object.amount', 'gte', 1000),
          has_note: matchField('note', 'exists'),
        },
      };
      `,
      {
        body: JSON.stringify({
          data: { object: { currency: 'usd', amount: 2500 } },
          items: [{ sku: 'SKU-42' }],
        }),
        headers: {},
        eventType: 'charge.succeeded',
        sourceName: 'stripe',
      },
    );

    expect(res.dropped).toBe(false);
    expect(JSON.parse(res.body)).toEqual({
      currency: 'usd',
      first_sku: 'SKU-42',
      missing: 'fallback',
      is_usd: true,
      is_big: true,
      has_note: false,
    });
  });

  it('requires the { payload, headers?, decisions? } envelope', () => {
    expect(() =>
      applyTransform(`return payload;`, {
        body: JSON.stringify({ ok: true }),
        headers: {},
        eventType: null,
        sourceName: 'generic',
      }),
    ).toThrow(/payload, headers\?, query\?, query_string\?, decisions/);

    expect(() =>
      applyTransform(`return { drop: true, reason: 'legacy' };`, {
        body: JSON.stringify({ ok: true }),
        headers: {},
        eventType: null,
        sourceName: 'generic',
      }),
    ).toThrow(/payload, headers\?, query\?, query_string\?, decisions/);

    expect(() =>
      applyTransform(`return { skip: true };`, {
        body: JSON.stringify({ ok: true }),
        headers: {},
        eventType: null,
        sourceName: 'generic',
      }),
    ).toThrow(/payload, headers\?, query\?, query_string\?, decisions/);
  });

  it('parses { payload, decisions } including drop, routing, delay, retries, defer, and dedupe', () => {
    const res = applyTransform(
      `return {
        payload: { ...payload, routed: true },
        decisions: {
          include_endpoints: ['orders-receiver', 'orders-receiver'],
          exclude_endpoints: ['audit'],
          delay_ms: '2500',
          max_retries: 0,
          defer_until: '2026-12-22T18:00:00.000Z',
          dedupe_key: ' order-1 ',
          dedupe_window_ms: 5000,
        },
      };`,
      {
        body: JSON.stringify({ id: 'order-1' }),
        headers: { 'content-type': 'application/json' },
        eventType: 'order.created',
        sourceName: 'orders',
      },
    );

    expect(res.dropped).toBe(false);
    expect(JSON.parse(res.body)).toEqual({ id: 'order-1', routed: true });
    expect(res.decisions).toMatchObject({
      drop: false,
      include_endpoints: ['orders-receiver'],
      exclude_endpoints: ['audit'],
      delay_ms: 2500,
      max_retries: 0,
      defer_until: '2026-12-22T18:00:00.000Z',
      dedupe_key: 'order-1',
      dedupe_window_ms: 5000,
    });
  });

  it('treats decisions.drop as a clean skip and clamps out-of-range retry/delay values', () => {
    const dropped = applyTransform(
      `return { payload, decisions: { drop: true, reason: ' unpaid ' } };`,
      {
        body: JSON.stringify({ status: 'pending' }),
        headers: {},
        eventType: null,
        sourceName: 'orders',
      },
    );
    expect(dropped.dropped).toBe(true);
    expect(dropped.dropReason).toBe('unpaid');
    expect(dropped.decisions.drop).toBe(true);

    const clamped = applyTransform(
      `return { payload, decisions: { delay_ms: 999999999, max_retries: 99 } };`,
      {
        body: '{}',
        headers: {},
        eventType: null,
        sourceName: 'orders',
      },
    );
    expect(clamped.decisions.delay_ms).toBe(86_400_000);
    expect(clamped.decisions.max_retries).toBe(50);
  });
});
