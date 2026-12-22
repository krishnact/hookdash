import { describe, it, expect } from 'vitest';
import {
  buildDeliveryContext,
  renderHeadersTemplate,
  renderTemplate,
} from '../src/delivery/templates.js';
import { applyTransform } from '../src/delivery/transform.js';

describe('Context templates for Custom Headers & Transform Scripts', () => {
  const ctx = buildDeliveryContext({
    source: { id: 'src_1', name: 'stripe', provider: 'stripe' },
    endpoint: {
      id: 'ep_9',
      url: 'https://receiver.test/hook',
      drain_policy: 'fifo',
      batch_size: null,
      batch_window_ms: null,
    },
    router: { id: 'rtr_1', name: 'default' },
    workspace: { id: 'ws_prod', slug: 'billing-prod' },
    requestHeaders: {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'stripe-signature': 't=123,v1=abc',
    },
    rawBody: JSON.stringify({
      id: 'evt_raw_1',
      data: { object: { metadata: { tenant_id: 'acme' }, items: [{ sku: 'PRO' }] } },
    }),
    receivedAt: '2026-12-21T12:00:00.000Z',
    signatureValid: 1,
    eventId: 'evt_123',
    eventType: 'invoice.paid',
    deliveryId: 'del_456',
    attempts: 2,
  });

  it('renders source, endpoint, workspace, request, event, delivery, and payload paths with fallbacks', () => {
    expect(renderTemplate('{{source.name}}', ctx)).toBe('stripe');
    expect(renderTemplate('{{source.provider}}', ctx)).toBe('stripe');
    expect(renderTemplate('{{endpoint.id}}', ctx)).toBe('ep_9');
    expect(renderTemplate('{{workspace.slug}}', ctx)).toBe('billing-prod');
    expect(renderTemplate('{{event.id}}', ctx)).toBe('evt_123');
    expect(renderTemplate('{{event.type}}', ctx)).toBe('invoice.paid');
    expect(renderTemplate('{{delivery.attempt}}', ctx)).toBe('3');
    expect(renderTemplate('{{request.headers.x-github-event}}', ctx)).toBe('push');
    expect(renderTemplate('{{payload.data.object.metadata.tenant_id}}', ctx)).toBe('acme');
    expect(renderTemplate('{{payload.data.object.items.0.sku}}', ctx)).toBe('PRO');
    expect(renderTemplate('{{payload.missing || "fallback-val"}}', ctx)).toBe('fallback-val');
    expect(renderTemplate('{{workspace_slug}}/{{source_name}}', ctx)).toBe('billing-prod/stripe');
    expect(renderTemplate('{{router.name}}', ctx)).toBe('default');
    expect(renderTemplate('{{router_name}}', ctx)).toBe('default');
  });

  it('blocks unsafe prototype segments and never crashes on missing paths', () => {
    expect(renderTemplate('{{payload.__proto__.polluted}}', ctx)).toBe('');
    expect(renderTemplate('{{source.constructor.name}}', ctx)).toBe('');
    expect(renderTemplate('{{payload.nope.deep.path}}', ctx)).toBe('');
  });

  it('renders custom headers JSON, strips CR/LF, lowercases keys, and omits empty template headers', () => {
    const injectedCtx = buildDeliveryContext({
      ...ctx,
      rawBody: JSON.stringify({ evil: 'ok\r\nX-Injected: bad' }),
    });
    const out = renderHeadersTemplate(
      {
        'X-Source': '{{source.name}}',
        'X-Workspace': '{{workspace.slug}}',
        'X-Tenant': '{{payload.missing}}',
        'X-Fallback': '{{payload.missing || "none"}}',
        'X-Sanitized': '{{payload.evil}}',
        'X-Static': 'fixed-value',
      },
      injectedCtx,
    );

    expect(out['x-source']).toBe('stripe');
    expect(out['x-workspace']).toBe('billing-prod');
    expect('x-tenant' in out).toBe(false); // omitted when template resolved empty
    expect(out['x-fallback']).toBe('none');
    expect(out['x-sanitized']).not.toMatch(/[\r\n]/);
    expect(out['x-static']).toBe('fixed-value');
  });

  it('exposes full source, endpoint, workspace, request, event, delivery, and renderTemplate inside transform scripts', () => {
    const result = applyTransform(
      `
      return {
        payload: {
          tenant: payload.data.object.metadata.tenant_id,
          src: source.name,
          provider: source.provider,
          ep: endpoint.id,
          ws: workspace.slug,
          sig: request.headers['stripe-signature'],
          ev_id: event.id,
          attempt: delivery.attempt,
          label: renderTemplate('{{workspace.slug}}:{{source.name}}:{{payload.data.object.items.0.sku}}')
        },
        headers: {
          ...headers,
          'x-ctx-ep': endpoint.id,
          'x-ctx-ws': workspace.slug,
          'x-ctx-sig': request.headers['stripe-signature']
        }
      };
      `,
      {
        body: ctx.request.raw_body,
        headers: ctx.request.headers,
        eventType: ctx.event.type,
        sourceName: ctx.source.name,
        context: ctx,
      },
    );

    const parsed = JSON.parse(result.body);
    expect(parsed).toEqual({
      tenant: 'acme',
      src: 'stripe',
      provider: 'stripe',
      ep: 'ep_9',
      ws: 'billing-prod',
      sig: 't=123,v1=abc',
      ev_id: 'evt_123',
      attempt: 3,
      label: 'billing-prod:stripe:PRO',
    });
    expect(result.headers['x-ctx-ep']).toBe('ep_9');
    expect(result.headers['x-ctx-ws']).toBe('billing-prod');
    expect(result.headers['x-ctx-sig']).toBe('t=123,v1=abc');
  });
});
