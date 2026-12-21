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
    dbQuery
      .mockResolvedValueOnce({ rows: [{ name: 'orders', provider: 'generic', signing_secret: 'sec', rate_limit_count: null, rate_limit_window_sec: null, active: 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 'ev_pending', source_name: 'orders', event_type: 'order.created', headers: '{}', body: '{}', content_type: 'application/json', signature_valid: 1, received_at: new Date().toISOString() }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'del_p1', event_id: 'ev_pending', endpoint_url: 'https://a.test/hook', endpoint_source_name: 'orders', status: 'pending', attempts: 0, next_retry_at: null, last_error: null, created_at: new Date().toISOString() }],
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
    expect(json.pending_events).toHaveLength(1);
    const pendingSql = dbQuery.mock.calls[5][0];
    expect(pendingSql).toContain("d.status IN ('pending', 'retrying')");
  });

  it('ignores delivered (success) delivery rows even if present in an imported backup file', async () => {
    mockTxQuery
      .mockResolvedValueOnce({ rows: [{ id: 'src_1', name: 'orders' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'ep_1', url: 'https://a.test/hook', source_id: 'src_1' }] })
      .mockResolvedValueOnce({ rowCount: 1 }) // insert event
      .mockResolvedValueOnce({ rowCount: 1 }) // insert pending delivery
      .mockResolvedValueOnce({ rows: [] }); // pg_notify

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
                { id: 'del_done', endpoint_url: 'https://a.test/hook', endpoint_source_name: 'orders', status: 'success' },
                { id: 'del_wait', endpoint_url: 'https://a.test/hook', endpoint_source_name: 'orders', status: 'pending' },
              ],
            },
            {
              id: 'ev_delivered_only',
              source_name: 'orders',
              headers: {},
              body: '{}',
              deliveries: [
                { id: 'del_ok', endpoint_url: 'https://a.test/hook', endpoint_source_name: 'orders', status: 'success' },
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
});
