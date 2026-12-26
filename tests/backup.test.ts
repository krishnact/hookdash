import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mockTxQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  withTransaction: async (fn: (client: { query: typeof mockTxQuery }) => Promise<unknown>) =>
    fn({ query: mockTxQuery }),
}));

import { backupRoutes } from '../src/api/backup.js';

describe('one-click backup export/import (never delivered events)', () => {
  let app: FastifyInstance;
  let dbQuery: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    mockTxQuery.mockReset();
    dbQuery = vi.fn().mockResolvedValue({ rows: [] });
    app = Fastify();
    app.decorate('db', { query: dbQuery } as any);
    await app.register(backupRoutes, { prefix: '/api/backup' });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('exports only pending/retrying events when include_pending_events=true', async () => {
    dbQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes("d.status IN ('pending', 'retrying')") && sql.includes('FROM events e')) {
        return {
          rows: [{ id: 'ev_pending', source_name: 'orders', event_type: 'order.created', headers: '{}', body: '{}', content_type: 'application/json', signature_valid: 1, received_at: new Date().toISOString() }],
        };
      }
      if (typeof sql === 'string' && sql.includes('FROM endpoints e')) {
        return {
          rows: [{
            url: 'https://a.test/hook',
            http_method: 'POST',
            timeout_ms: 30000,
            connect_timeout_ms: 10000,
            allow_insecure_tls: 0,
            max_retries: 8,
            initial_delay_ms: 0,
            drain_policy: 'fifo',
            dynamic: 0,
            domain_id: 'dom_acme',
            event_type: 'order.created',
            active: 1,
          }],
        };
      }
      if (typeof sql === 'string' && sql.includes('FROM deliveries d')) {
        return {
          rows: [{ id: 'del_p1', event_id: 'ev_pending', endpoint_url: 'https://a.test/hook', router_name: 'default', status: 'pending', attempts: 0, next_retry_at: null, last_error: null, created_at: new Date().toISOString() }],
        };
      }
      if (typeof sql === 'string' && sql.includes('FROM sources WHERE workspace_id')) {
        return { rows: [{ name: 'orders', provider: 'generic', signing_secret: 'sec', rate_limit_count: null, rate_limit_window_sec: null, active: 1 }] };
      }
      return { rows: [] };
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/backup/export?include_pending_events=true',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/hookrelay-backup-(?:default-)?\d{4}-\d{2}-\d{2}\.json/);
    const json = res.json();
    expect(json.format).toBe('hookrelay-backup');
    expect(json.sources[0].signing_secret).toBeUndefined(); // secrets omitted by default
    expect(json.endpoints[0]).toMatchObject({ domain_id: 'dom_acme', event_type: 'order.created' });
    expect(json.pending_events).toHaveLength(1);
    const pendingSql = dbQuery.mock.calls.find((call) => String(call[0]).includes('FROM events e'))?.[0];
    expect(pendingSql).toContain("d.status IN ('pending', 'retrying')");
  });

  it('ignores delivered (success) delivery rows even if present in an imported backup file', async () => {
    mockTxQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('SELECT id, name FROM sources')) {
        return { rows: [{ id: 'src_1', name: 'orders' }] };
      }
      if (typeof sql === 'string' && sql.includes('SELECT id, url FROM endpoints')) {
        return { rows: [{ id: 'ep_1', url: 'https://a.test/hook' }] };
      }
      if (typeof sql === 'string' && sql.includes('FROM routers WHERE workspace_id') && sql.includes('is_default')) {
        return { rows: [{ id: 'rtr_default' }] };
      }
      if (typeof sql === 'string' && sql.includes('SELECT id, name FROM routers')) {
        return { rows: [{ id: 'rtr_default', name: 'default' }] };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO events')) {
        return { rowCount: 1 };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO deliveries')) {
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/backup/import',
      payload: {
        import_pending_events: true,
        backup: {
          sources: [],
          endpoints: [],
          pending_events: [
            {
              id: 'ev_mix',
              source_name: 'orders',
              headers: {},
              body: '{}',
              deliveries: [
                { id: 'del_done', endpoint_url: 'https://a.test/hook', status: 'success' },
                { id: 'del_wait', endpoint_url: 'https://a.test/hook', status: 'pending' },
              ],
            },
            {
              id: 'ev_delivered_only',
              source_name: 'orders',
              headers: {},
              body: '{}',
              deliveries: [
                { id: 'del_ok', endpoint_url: 'https://a.test/hook', status: 'success' },
              ],
            },
          ],
        },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().pending_events_imported).toBe(1);
    expect(res.json().pending_deliveries_imported).toBe(1);
    expect(res.json().skipped_delivered_deliveries).toBe(2);
  });

  it('rejects deliveries with invalid endpoint_url_override during backup import', async () => {
    mockTxQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('SELECT id, name FROM sources')) {
        return { rows: [{ id: 'src_1', name: 'orders' }] };
      }
      if (typeof sql === 'string' && sql.includes('SELECT id, url FROM endpoints')) {
        return { rows: [{ id: 'ep_1', url: 'https://a.test/hook' }] };
      }
      if (typeof sql === 'string' && sql.includes('FROM routers WHERE workspace_id') && sql.includes('is_default')) {
        return { rows: [{ id: 'rtr_default' }] };
      }
      if (typeof sql === 'string' && sql.includes('SELECT id, name FROM routers')) {
        return { rows: [{ id: 'rtr_default', name: 'default' }] };
      }
      return { rows: [], rowCount: 1 };
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/backup/import',
      payload: {
        import_pending_events: true,
        backup: {
          sources: [],
          endpoints: [],
          pending_events: [
            {
              id: 'ev_bad_override',
              source_name: 'orders',
              headers: {},
              body: '{}',
              deliveries: [
                { id: 'del_bad', endpoint_url: 'https://a.test/hook', endpoint_url_override: 'file:///etc/passwd', status: 'pending' },
                { id: 'del_good', endpoint_url: 'https://a.test/hook', endpoint_url_override: 'https://tenant.test/hook', status: 'pending' },
              ],
            },
          ],
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.pending_deliveries_imported).toBe(1);
    expect(json.warnings.some((w: string) => w.includes('invalid endpoint_url_override'))).toBe(true);
    const insertCall = mockTxQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO deliveries'));
    expect(insertCall?.[1][9]).toBe('https://tenant.test/hook');
  });
});
