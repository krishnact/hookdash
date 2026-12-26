import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { authRoutes } from '../src/api/auth.js';
import { endpointRoutes } from '../src/api/endpoints.js';

describe('assigned read-only domain_id', () => {
  it('GET /api/auth/domain-profiles returns only the current user profile', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const app = Fastify();
    app.decorate('db', { query } as any);
    app.addHook('preHandler', async (request) => {
      const role = request.headers['x-test-mode'];
      if (role === 'local') {
        request.authUser = {
          id: 'usr_1',
          username: 'alice',
          domain_id: 'dom_alice',
          display_name: 'Alice',
          role: 'operator',
          is_env_admin: false,
          must_change_password: false,
          has_local_password: true,
          owner_key: 'user:usr_1',
          organization_id: 'org_acme',
          organization_slug: 'acme',
          organization_name: 'Acme',
          organization_domain_id: 'dom_alice',
          organization_status: 'active',
          is_site_admin_org: false,
          org_role: 'operator',
        };
      } else {
        request.authUser = {
          id: 'env:admin',
          username: 'admin',
          domain_id: null,
          display_name: 'Environment Admin',
          role: 'admin',
          is_env_admin: true,
          must_change_password: false,
          has_local_password: false,
          owner_key: 'env:admin',
          organization_id: 'org_site_admin',
          organization_slug: 'site-admin',
          organization_name: 'Site Admin',
          organization_domain_id: '',
          organization_status: 'active',
          is_site_admin_org: true,
          org_role: 'super_admin',
        };
      }
    });
    await app.register(authRoutes, { prefix: '/api/auth' });
    await app.ready();

    const localRes = await app.inject({
      method: 'GET',
      url: '/api/auth/domain-profiles',
      headers: { 'x-test-mode': 'local' },
    });
    expect(localRes.statusCode).toBe(200);
    expect(localRes.json()).toEqual({
      profiles: [{ display_name: 'Acme', domain_id: 'dom_alice' }],
    });
    expect(query).not.toHaveBeenCalled();

    const envRes = await app.inject({
      method: 'GET',
      url: '/api/auth/domain-profiles',
      headers: { 'x-test-mode': 'env' },
    });
    expect(envRes.statusCode).toBe(200);
    expect(envRes.json()).toEqual({ profiles: [] });

    await app.close();
  });

  it('auto-assigns caller domain_id on POST and blocks non-admins from assigning another user domain_id', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workspaces')) {
        return { rows: [{ id: 'ws_default', slug: 'default', name: 'Default', is_default: 1 }] };
      }
      if (sql.includes('SELECT 1 FROM users WHERE domain_id')) {
        return { rows: [{ '?column?': 1 }] };
      }
      if (sql.includes('SELECT * FROM endpoints WHERE id = $1')) {
        return {
          rows: [
            {
              id: 'ep_1',
              workspace_id: 'ws_default',
              url: 'https://example.test/hook',
              http_method: 'POST',
              event_filter: null,
              headers: null,
              timeout_ms: 30000,
              connect_timeout_ms: 10000,
              allow_insecure_tls: 0,
              max_retries: 8,
              initial_delay_ms: 0,
              drain_policy: 'fifo',
              dynamic: 0,
              domain_id: 'dom_alice',
              event_type: 'order.created',
              locked: 0,
              unlocked_until: null,
              created_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (sql.includes('FROM routers WHERE workspace_id')) {
        return { rows: [{ id: 'rtr_default' }] };
      }
      return { rows: [], rowCount: 1 };
    });

    const app = Fastify();
    app.decorate('db', { query } as any);
    app.addHook('preHandler', async (request) => {
      request.authUser = {
        id: 'usr_1',
        username: 'alice',
        domain_id: 'dom_alice',
        display_name: 'Alice',
        role: 'operator',
        is_env_admin: false,
        must_change_password: false,
        has_local_password: true,
        owner_key: 'user:usr_1',
        organization_id: 'org_acme',
        organization_slug: 'acme',
        organization_name: 'Acme',
        organization_domain_id: 'dom_alice',
        organization_status: 'active',
        is_site_admin_org: false,
        org_role: 'operator',
      };
    });
    await app.register(endpointRoutes, { prefix: '/api/endpoints' });
    await app.ready();

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/endpoints',
      payload: {
        url: 'https://example.test/hook',
        domain_id: 'dom_bob',
      },
    });
    expect(forbidden.statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: '/api/endpoints',
      payload: {
        url: 'https://example.test/hook',
        event_type: 'order.created',
      },
    });
    expect(created.statusCode).toBe(200);
    const insertCall = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO endpoints'));
    expect(insertCall?.[1][26]).toBe('dom_alice');

    await app.close();
  });

  it('blocks non-admins from changing an endpoint to another user domain_id on PUT', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM workspaces')) {
        return { rows: [{ id: 'ws_default', slug: 'default', name: 'Default', is_default: 1 }] };
      }
      if (sql.includes('FROM endpoints WHERE id = $1 AND workspace_id = $2')) {
        return {
          rows: [
            {
              id: 'ep_1',
              workspace_id: 'ws_default',
              url: 'https://example.test/hook',
              http_method: 'POST',
              event_filter: null,
              headers: null,
              timeout_ms: 30000,
              connect_timeout_ms: 10000,
              allow_insecure_tls: 0,
              max_retries: 8,
              initial_delay_ms: 0,
              drain_policy: 'fifo',
              dynamic: 0,
              domain_id: 'dom_alice',
              event_type: 'order.created',
              locked: 0,
              unlocked_until: null,
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const app = Fastify();
    app.decorate('db', { query } as any);
    app.addHook('preHandler', async (request) => {
      request.authUser = {
        id: 'usr_1',
        username: 'alice',
        domain_id: 'dom_alice',
        display_name: 'Alice',
        role: 'operator',
        is_env_admin: false,
        must_change_password: false,
        has_local_password: true,
        owner_key: 'user:usr_1',
        organization_id: 'org_acme',
        organization_slug: 'acme',
        organization_name: 'Acme',
        organization_domain_id: 'dom_alice',
        organization_status: 'active',
        is_site_admin_org: false,
        org_role: 'operator',
      };
    });
    await app.register(endpointRoutes, { prefix: '/api/endpoints' });
    await app.ready();

    const forbidden = await app.inject({
      method: 'PUT',
      url: '/api/endpoints/ep_1',
      payload: { domain_id: 'dom_bob' },
    });
    expect(forbidden.statusCode).toBe(403);

    await app.close();
  });
});
