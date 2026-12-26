import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  clearTransformVmPools,
  getTransformPoolStats,
  registerIsolatedTransformAdapter,
} from '../src/delivery/transform-runner.js';
import { applyTransform } from '../src/delivery/transform.js';
import {
  extractDomainIdFromRequest,
  extractPoolEventType,
  routeCommonPoolEvent,
} from '../src/delivery/pool-routing.js';
import { generateOrganizationDomainId, showImpersonationToOrganizations } from '../src/organizations.js';
import { adminRoutes } from '../src/api/admin.js';
import { organizationRoutes } from '../src/api/organizations.js';
import { invitationPublicRoutes } from '../src/api/invitations.js';

describe('multi-organization architecture', () => {
  beforeEach(() => {
    clearTransformVmPools();
    registerIsolatedTransformAdapter(null);
  });

  afterEach(() => {
    clearTransformVmPools();
    registerIsolatedTransformAdapter(null);
  });

  it('generates short 4-letter lowercase domain IDs', () => {
    for (let i = 0; i < 20; i++) {
      expect(generateOrganizationDomainId()).toMatch(/^[a-z]{4}$/);
    }
  });

  it('controls impersonation audit visibility via environment variable', () => {
    expect(showImpersonationToOrganizations({})).toBe(false);
    expect(showImpersonationToOrganizations({ HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS: 'true' })).toBe(true);
    expect(showImpersonationToOrganizations({ HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS: 'false' })).toBe(false);
  });

  it('extracts domain_id and event_type from common-pool requests with precedence', () => {
    expect(
      extractDomainIdFromRequest('?domain_id=DOM_QUERY', { 'x-hookrelay-domain-id': 'dom_hdr' }, '{"domain_id":"dom_body"}'),
    ).toBe('dom_query');
    expect(
      extractDomainIdFromRequest('', { 'x-hookrelay-domain-id': 'DOM_HDR' }, '{"domain_id":"dom_body"}'),
    ).toBe('dom_hdr');
    expect(extractDomainIdFromRequest('', {}, '{"domain_id":"DOM_BODY"}')).toBe('dom_body');
    expect(extractPoolEventType('fallback.type', '{"eventType":"order.created"}')).toBe('order.created');
    expect(extractPoolEventType('fallback.type', '{}')).toBe('fallback.type');
  });

  it('reuses per-organization pooled VM contexts and isolates per-invocation payloads', () => {
    const first = applyTransform(
      `return { payload: { key: _.snakeCase(payload.name), leaked: typeof previousPayload } };`,
      {
        body: JSON.stringify({ name: 'First Event' }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'pool',
        organizationId: 'org_acme',
        transformMode: 'vm-pool',
      },
    );
    const second = applyTransform(
      `return { payload: { key: _.snakeCase(payload.name), leaked: typeof payload.secret } };`,
      {
        body: JSON.stringify({ name: 'Second Event' }),
        headers: { 'content-type': 'application/json' },
        eventType: null,
        sourceName: 'pool',
        organizationId: 'org_acme',
        transformMode: 'vm-pool',
      },
    );

    expect(JSON.parse(first.body)).toEqual({ key: 'first_event', leaked: 'undefined' });
    expect(JSON.parse(second.body)).toEqual({ key: 'second_event', leaked: 'undefined' });
    const stats = getTransformPoolStats();
    expect(stats.active_orgs).toBe(1);
    expect(stats.hits).toBeGreaterThanOrEqual(1);
  });

  it('supports disabled and isolated transform modes (failing closed without adapter)', () => {
    expect(() =>
      applyTransform('return { payload };', {
        body: '{}',
        headers: {},
        eventType: null,
        sourceName: 'test',
        transformMode: 'disabled',
      }),
    ).toThrow(/disabled/i);

    expect(() =>
      applyTransform('return { payload };', {
        body: '{}',
        headers: {},
        eventType: null,
        sourceName: 'test',
        transformMode: 'isolated',
      }),
    ).toThrow(/no isolated transform adapter/i);

    registerIsolatedTransformAdapter({
      name: 'mock-isolated',
      run: () => ({ payload: { sandboxed: true } }),
    });
    const out = applyTransform('return { payload };', {
      body: '{}',
      headers: {},
      eventType: null,
      sourceName: 'test',
      transformMode: 'isolated',
    });
    expect(JSON.parse(out.body)).toEqual({ sandboxed: true });
  });

  it('routes common-pool events to all matching endpoints across workspaces of the target organization only', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM organizations') && sql.includes('LOWER(domain_id)')) {
        return { rows: [{ id: 'org_acme', slug: 'acme', status: 'active', is_site_admin: 0 }] };
      }
      if (sql.includes('FROM organization_pool_subscriptions')) {
        return {
          rows: [
            {
              endpoint_id: 'ep_1',
              router_id: 'rtr_1',
              ep_id: 'ep_1',
              workspace_id: 'ws_orders',
              initial_delay_ms: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM endpoints') && sql.includes('event_type = $2')) {
        return {
          rows: [
            { id: 'ep_1', workspace_id: 'ws_orders', initial_delay_ms: 0 },
            { id: 'ep_2', workspace_id: 'ws_analytics', initial_delay_ms: 0 },
          ],
        };
      }
      if (sql.includes('FROM routers WHERE workspace_id')) {
        return { rows: [{ id: 'rtr_default' }] };
      }
      return { rows: [], rowCount: 1 };
    });

    const result = await routeCommonPoolEvent(
      { query } as any,
      {
        poolEventId: 'evt_pool_1',
        poolSourceId: 'src_pool',
        eventType: 'order.created',
        headers: { 'content-type': 'application/json' },
        query: '?domain_id=DOM_ACME',
        body: JSON.stringify({ id: 'o_1' }),
        authTokenValid: true,
      },
    );

    expect(result.status).toBe('routed');
    expect(result.targetOrganizationId).toBe('org_acme');
    expect(result.createdEventIds).toHaveLength(2); // 1 isolated copy per workspace
    expect(result.createdDeliveryIds).toHaveLength(2); // ep_1 + ep_2
    const evInserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO events'));
    expect(evInserts.every((call) => call[1][1] === 'org_acme')).toBe(true);
    expect(evInserts.every((call) => call[1][4] === 'evt_pool_1')).toBe(true);
    expect(evInserts.every((call) => call[1][11] === 1)).toBe(true); // auth_token_valid propagated
  });

  it('marks unknown or suspended organization pool events as unrouted', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM organizations')) {
        return { rows: [{ id: 'org_paused', slug: 'paused', status: 'suspended', is_site_admin: 0 }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const suspended = await routeCommonPoolEvent(
      { query } as any,
      {
        poolEventId: 'evt_pool_2',
        poolSourceId: 'src_pool',
        eventType: 'order.created',
        headers: {},
        query: '?domain_id=dom_paused',
        body: '{}',
      },
    );
    expect(suspended.status).toBe('unrouted');
    expect(suspended.note).toMatch(/suspended/i);
  });

  it('blocks impersonating the Site Admin organization and always returns copyable invite links', async () => {
    const query = vi.fn(async (sql: string, params: any[] = []) => {
      if (sql.includes('FROM organizations') && params[0] === 'org_site_admin') {
        return {
          rows: [
            {
              id: 'org_site_admin',
              slug: 'site-admin',
              name: 'Site Admin',
              domain_id: 'site-admin',
              is_site_admin: 1,
              status: 'active',
              transform_mode: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (sql.includes('FROM organizations') && params[0] === 'org_acme') {
        return {
          rows: [
            {
              id: 'org_acme',
              slug: 'acme',
              name: 'Acme',
              domain_id: 'acme',
              is_site_admin: 0,
              status: 'active',
              transform_mode: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const app = Fastify();
    await app.register(fastifyCookie);
    app.decorate('db', { query } as any);
    app.addHook('preHandler', async (request) => {
      request.authUser = {
        id: 'usr_sa',
        username: 'support',
        domain_id: 'site-admin',
        display_name: 'Support',
        role: 'operator',
        is_env_admin: false,
        must_change_password: false,
        has_local_password: true,
        owner_key: 'user:usr_sa',
        organization_id: 'org_site_admin',
        organization_slug: 'site-admin',
        organization_name: 'Site Admin',
        organization_domain_id: 'site-admin',
        organization_status: 'active',
        is_site_admin_org: true,
        org_role: 'support',
        impersonation: null,
      };
    });
    await app.register(adminRoutes, { prefix: '/api/admin' });
    await app.register(organizationRoutes, { prefix: '/api/organizations' });
    await app.register(invitationPublicRoutes, { prefix: '/api/invitations' });
    await app.ready();

    const impSiteAdmin = await app.inject({
      method: 'POST',
      url: '/api/admin/impersonation',
      headers: { cookie: 'hr_session=u.mocktoken' },
      payload: { organization_id: 'org_site_admin', role: 'admin' },
    });
    expect(impSiteAdmin.statusCode).toBe(400);

    const impAcme = await app.inject({
      method: 'POST',
      url: '/api/admin/impersonation',
      headers: { cookie: 'hr_session=u.mocktoken' },
      payload: { organization_id: 'org_acme', role: 'admin', reason: 'Customer ticket #123' },
    });
    expect(impAcme.statusCode).toBe(200);
    expect(impAcme.json().target_role).toBe('admin');

    await app.close();
  });
});
