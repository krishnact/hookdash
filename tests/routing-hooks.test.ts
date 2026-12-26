import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchEventDeliveries } from '../src/delivery/router-dispatch.js';
import { clearRoutingHookCache, runRoutingHook, type RoutingHookInput } from '../src/delivery/routing-hooks.js';

const input: RoutingHookInput = {
  body: '{"order":1}',
  headers: { 'content-type': 'application/json' },
  query: '',
  eventType: 'order.created',
  sourceName: 'orders',
  context: {},
  platform: { eventRegistry: Object.freeze({}) },
};

describe('routing hooks', () => {
  let directory: string;
  let originalHooksDirectory: string | undefined;

  beforeEach(async () => {
    clearRoutingHookCache();
    directory = await mkdtemp(join(tmpdir(), 'hookrelay-hooks-'));
    originalHooksDirectory = process.env.HOOKRELAY_HOOKS_DIR;
    process.env.HOOKRELAY_HOOKS_DIR = directory;
  });

  afterEach(async () => {
    if (originalHooksDirectory === undefined) delete process.env.HOOKRELAY_HOOKS_DIR;
    else process.env.HOOKRELAY_HOOKS_DIR = originalHooksDirectory;
    await rm(directory, { recursive: true, force: true });
  });

  it('runs the default hook and allows ordinary Node.js module imports', async () => {
    await writeFile(
      join(directory, 'pre-routing.js'),
      `import { isDeepStrictEqual } from 'node:util';
       export default async function (event) {
         if (isDeepStrictEqual(event.headers['content-type'], 'application/json')) {
           event.headers['x-hook'] = 'default';
         }
         return event;
       }`,
    );

    const result = await runRoutingHook('pre-routing', 'orders', structuredClone(input));
    expect(result?.headers['x-hook']).toBe('default');
  });

  it('prefers router-specific hooks and reloads them after edits', async () => {
    const routerHook = join(directory, 'orders.pre-routing.js');
    await writeFile(routerHook, `export default () => ({ body: 'specific' });`);
    const first = await runRoutingHook('pre-routing', 'orders', structuredClone(input));
    expect(first?.body).toBe('specific');

    await writeFile(routerHook, `export default () => ({ body: 'updated' });`);
    const updated = await runRoutingHook('pre-routing', 'orders', structuredClone(input));
    expect(updated?.body).toBe('updated');
  });

  it('runs hooks around router transforms and uses the pre-hook event type for routing', async () => {
    await writeFile(
      join(directory, 'pre-routing.js'),
      `export default (event) => ({ ...event, eventType: 'order.created', body: '{"pre":true}' });`,
    );
    await writeFile(
      join(directory, 'post-routing.js'),
      `export default (event) => ({ ...event, body: JSON.stringify({ ...JSON.parse(event.body), post: true }) });`,
    );
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });

    const ids = await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_hook',
        routes: [
          {
            router_id: 'rtr_1',
            router_name: 'orders',
            router_event_filter: JSON.stringify(['order.created']),
            router_transform_script: null,
            endpoint_id: 'ep_1',
            endpoint_name: 'orders',
            endpoint_url: 'https://example.test',
            endpoint_dynamic: 0,
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
        ],
        receivedAt: new Date(),
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'unmatched',
        headers: {},
        body: '{}',
      },
    );

    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(ids).toHaveLength(1);
    expect(JSON.parse(insert?.[1][9])).toEqual({ pre: true, post: true });
  });

  it('exposes the event registry to pre-routing hooks and lets them override endpoint selection', async () => {
    await writeFile(
      join(directory, 'pre-routing.js'),
      `export default ({ platform }) => ({
        endpointIds: platform.eventRegistry.dom_acme['order.created'].filter((id) => id === 'ep_2')
      });`,
    );
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_registry_hook',
        routes: [
          {
            router_id: 'rtr_1',
            router_name: 'orders',
            router_event_filter: null,
            router_transform_script: null,
            endpoint_id: 'ep_1',
            endpoint_name: 'one',
            endpoint_url: 'https://example.test/one',
            endpoint_dynamic: 0,
            endpoint_domain_id: 'dom_acme',
            endpoint_event_type: 'order.created',
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
          {
            router_id: 'rtr_1',
            router_name: 'orders',
            router_event_filter: null,
            router_transform_script: null,
            endpoint_id: 'ep_2',
            endpoint_name: 'two',
            endpoint_url: 'https://example.test/two',
            endpoint_dynamic: 0,
            endpoint_domain_id: 'dom_acme',
            endpoint_event_type: 'order.created',
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
        ],
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: {},
        query: '?domain_id=dom_acme',
        body: '{}',
      },
    );

    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(inserts.map((call) => call[1][3])).toEqual(['ep_2']);
  });

  it('isolates in-place header mutations across routers and passthrough fallback', async () => {
    await writeFile(
      join(directory, 'pre-routing.js'),
      `export default (event) => {
         event.headers['x-leaked'] = 'yes';
         return event;
       };`,
    );
    await writeFile(
      join(directory, 'second.pre-routing.js'),
      `export default (event) => {
         event.headers['x-saw-leak'] = event.headers['x-leaked'] || 'no';
         return event;
       };`,
    );
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await dispatchEventDeliveries(
      { query } as any,
      {
        eventId: 'evt_isolation',
        routes: [
          {
            router_id: 'rtr_1',
            router_name: 'first',
            router_event_filter: null,
            router_transform_script: 'throw new Error("boom");',
            router_transform_failure_policy: 'passthrough',
            endpoint_id: 'ep_1',
            endpoint_name: 'one',
            endpoint_url: 'https://example.test/one',
            endpoint_dynamic: 0,
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
          {
            router_id: 'rtr_2',
            router_name: 'second',
            router_event_filter: null,
            router_transform_script: null,
            endpoint_id: 'ep_2',
            endpoint_name: 'two',
            endpoint_url: 'https://example.test/two',
            endpoint_dynamic: 0,
            endpoint_event_filter: null,
            initial_delay_ms: 0,
          },
        ],
        workspace: { id: 'ws_default', slug: 'default' },
        source: { id: 'src_1', name: 'orders', provider: 'generic' },
        eventType: 'order.created',
        headers: { 'x-original': '1' },
        body: '{}',
      },
    );

    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(inserts).toHaveLength(2);
    expect(JSON.parse(inserts[0][1][10])).toEqual({ 'x-original': '1' });
    expect(JSON.parse(inserts[1][1][10])['x-saw-leak']).toBe('no');
  });

  it('rejects invalid hook results and event-type changes after routing', async () => {
    await writeFile(join(directory, 'post-routing.js'), `export default () => ({ eventType: 'changed' });`);
    await expect(runRoutingHook('post-routing', 'orders', structuredClone(input))).rejects.toThrow(
      /cannot change eventType/,
    );
  });
});
