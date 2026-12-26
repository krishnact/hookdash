import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTransformFailurePolicy, reprocessTransformFailed } from '../src/delivery/transform-failure.js';
import { clearRoutingHookCache } from '../src/delivery/routing-hooks.js';

describe('transform failure policy', () => {
  it('defaults unknown values to park', () => {
    expect(parseTransformFailurePolicy(undefined)).toBe('park');
    expect(parseTransformFailurePolicy('dead')).toBe('park');
    expect(parseTransformFailurePolicy('park')).toBe('park');
  });

  it('accepts passthrough', () => {
    expect(parseTransformFailurePolicy('passthrough')).toBe('passthrough');
  });
});

describe('reprocessTransformFailed', () => {
  let directory: string;
  let originalHooksDir: string | undefined;

  beforeEach(async () => {
    clearRoutingHookCache();
    directory = await mkdtemp(join(tmpdir(), 'hookrelay-reprocess-hooks-'));
    originalHooksDir = process.env.HOOKRELAY_HOOKS_DIR;
    process.env.HOOKRELAY_HOOKS_DIR = directory;
  });

  afterEach(async () => {
    if (originalHooksDir === undefined) delete process.env.HOOKRELAY_HOOKS_DIR;
    else process.env.HOOKRELAY_HOOKS_DIR = originalHooksDir;
    await rm(directory, { recursive: true, force: true });
  });

  it('re-runs routing hooks and stores dynamic URL overrides when reprocessing', async () => {
    await writeFile(
      join(directory, 'pre-routing.js'),
      `export default (event) => ({ ...event, headers: { ...event.headers, 'x-pre': '1' } });`,
    );
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM deliveries d')) {
        return {
          rows: [
            {
              id: 'del_1',
              event_id: 'evt_1',
              router_id: 'rtr_1',
              endpoint_id: 'ep_1',
              created_at: new Date(),
              first_eligible_at: null,
              transform_failed_stage: 'router',
              last_error: 'pre-routing hook error: previous failure',
              router_transformed_body: null,
              router_name: 'orders',
              router_transform_script: `return {
                payload,
                decisions: { endpoint_urls: { ep_1: 'https://tenant.example.test/hook' } }
              };`,
              router_transform_failure_policy: 'park',
              endpoint_name: 'orders',
              endpoint_url: 'https://example.test/base',
              endpoint_dynamic: 1,
              endpoint_transform_failure_policy: 'park',
              initial_delay_ms: 0,
              event_body: '{"ok":true}',
              event_headers: '{}',
              event_query: '',
              event_type: 'order.created',
              event_received_at: new Date(),
              event_content_type: 'application/json',
              event_signature_valid: 1,
              event_auth_token_valid: 0,
              source_id: 'src_1',
              source_name: 'orders',
              source_provider: 'generic',
              workspace_id: 'ws_default',
              workspace_slug: 'default',
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const result = await reprocessTransformFailed({ query } as any, { workspaceId: 'ws_default' });
    expect(result).toEqual({ matched: 1, requeued: 1, still_failed: 0, dropped: 0 });
    const updateCall = query.mock.calls.find(([sql]) => String(sql).includes("SET status = 'pending'"));
    expect(JSON.parse(updateCall?.[1][3])).toMatchObject({ 'x-pre': '1' });
    expect(updateCall?.[1][6]).toBe('https://tenant.example.test/hook');
  });
});
