import { describe, it, expect } from 'vitest';
import { applyTransform, validateTransformScript } from '../src/delivery/transform.js';

describe('Webhook forwarding transforms', () => {
  it('validates script syntax', () => {
    expect(validateTransformScript('return { ...payload, ok: true };')).toBeNull();
    expect(validateTransformScript('return {{{')).not.toBeNull();
  });

  it('transforms payload and mutates headers in sandbox', () => {
    const res = applyTransform(
      `
      headers['X-Custom-Source'] = source_name;
      return {
        event: event_type,
        amount_dollars: payload.amount / 100,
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
});
