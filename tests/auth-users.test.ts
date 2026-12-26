import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  createAuthHook,
  createEnvSessionToken,
  hashPassword,
  verifyEnvSessionToken,
  verifyPassword,
  validatePassword,
  sha256Hex,
  userHasLocalPassword,
  OIDC_PASSWORD_SENTINEL,
  type AuthConfig,
} from '../src/auth.js';

describe('local users, bcrypt passwords, env-admin tokens, and RBAC', () => {
  const envAuth: AuthConfig = { username: 'rootadmin', password: 'super-secret-env-password' };
  let app: FastifyInstance;
  let viewerHash: string;
  let dbAdminHash: string;

  beforeEach(async () => {
    viewerHash = await hashPassword('viewer-pass-123');
    dbAdminHash = await hashPassword('admin-pass-123');

    const mockDb = {
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes('FROM organization_memberships')) {
          const userId = params[0];
          if (userId === 'usr_op') {
            return {
              rows: [
                {
                  organization_id: 'org_default',
                  organization_slug: 'default',
                  organization_name: 'Default Organization',
                  organization_domain_id: 'default',
                  is_site_admin: 0,
                  status: 'active',
                  role: 'operator',
                },
              ],
            };
          }
          if (userId === 'usr_adm') {
            return {
              rows: [
                {
                  organization_id: 'org_default',
                  organization_slug: 'default',
                  organization_name: 'Default Organization',
                  organization_domain_id: 'default',
                  is_site_admin: 0,
                  status: 'active',
                  role: 'admin',
                },
              ],
            };
          }
          return { rows: [] };
        }
        if (sql.includes('FROM user_sessions s')) {
          const hash = params[0];
          if (hash === sha256Hex('u.viewer_tok')) {
            return {
              rows: [
                {
                  id: 'usr_op',
                  username: 'operator',
                  display_name: 'Operator User',
                  active: 1,
                  must_change_password: 0,
                  password_hash: viewerHash,
                },
              ],
            };
          }
          if (hash === sha256Hex('u.admin_tok')) {
            return {
              rows: [
                {
                  id: 'usr_adm',
                  username: 'dbadmin',
                  display_name: 'DB Admin',
                  active: 1,
                  must_change_password: 0,
                  password_hash: dbAdminHash,
                },
              ],
            };
          }
          return { rows: [] };
        }
        if (sql.includes('FROM users') && params[0] === 'operator') {
          return {
            rows: [
              {
                id: 'usr_op',
                username: 'operator',
                display_name: 'Operator User',
                password_hash: viewerHash,
                active: 1,
                must_change_password: 0,
              },
            ],
          };
        }
        if (sql.includes('FROM users') && params[0] === 'dbadmin') {
          return {
            rows: [
              {
                id: 'usr_adm',
                username: 'dbadmin',
                display_name: 'DB Admin',
                password_hash: dbAdminHash,
                active: 1,
                must_change_password: 0,
              },
            ],
          };
        }
        return { rows: [] };
      },
    } as any;

    app = Fastify();
    await app.register(fastifyCookie);
    app.addHook('onRequest', createAuthHook(envAuth, mockDb));

    app.get('/api/events', async (req) => ({ owner: req.authUser?.owner_key }));
    app.post('/api/events/bulk/retry', async () => ({ retried: true }));
    app.post('/api/events/:id/replay', async () => ({ replayed: true }));
    app.post('/api/sources', async () => ({ created: true }));
    app.post('/api/sources/:id/lock', async () => ({ locked: true }));
    app.get('/api/sources/export', async () => ({ exported: true }));
    app.post('/api/settings/saved-filters', async (req) => ({ owner: req.authUser?.owner_key }));
    app.put('/api/settings/limits', async () => ({ saved: true }));
    app.get('/api/users', async () => ({ users: [] }));
    app.post('/api/users', async () => ({ created: true }));
    app.get('/events', async () => '<html>SPA</html>');

    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('hashes and validates passwords with bcryptjs', async () => {
    expect(validatePassword('short')).not.toBeNull();
    expect(validatePassword('valid-password-1')).toBeNull();
    expect(await verifyPassword('viewer-pass-123', viewerHash)).toBe(true);
    expect(await verifyPassword('wrong-password', viewerHash)).toBe(false);
    expect(userHasLocalPassword(viewerHash)).toBe(true);
    expect(userHasLocalPassword(OIDC_PASSWORD_SENTINEL)).toBe(false);
  });

  it('signs env admin session tokens and invalidates them when HOOKRELAY_PASSWORD changes', () => {
    const token = createEnvSessionToken(envAuth);
    expect(verifyEnvSessionToken(token, envAuth)).toBe(true);
    expect(verifyEnvSessionToken(token, { ...envAuth, password: 'rotated-password' })).toBe(false);
  });

  it('keeps SPA HTML public and enforces 401 without WWW-Authenticate for browser API calls', async () => {
    const html = await app.inject({ method: 'GET', url: '/events' });
    expect(html.statusCode).toBe(200);

    const apiUnauth = await app.inject({ method: 'GET', url: '/api/events' });
    expect(apiUnauth.statusCode).toBe(401);
    expect(apiUnauth.headers['www-authenticate']).toBeUndefined();

    const basicBad = await app.inject({
      method: 'GET',
      url: '/api/events',
      headers: { authorization: 'Basic ' + Buffer.from('viewer:wrong').toString('base64') },
    });
    expect(basicBad.statusCode).toBe(401);
    expect(basicBad.headers['www-authenticate']).toContain('Basic');
  });

  it('enforces operator vs admin vs env-admin RBAC and per-user owner_key', async () => {
    // Operator: read, own saved filters, retries/replay, and editing unlocked sources allowed
    const opRead = await app.inject({
      method: 'GET',
      url: '/api/events',
      headers: { cookie: 'hr_session=u.viewer_tok' },
    });
    expect(opRead.statusCode).toBe(200);
    expect(opRead.json().owner).toBe('user:usr_op');

    const opFilter = await app.inject({
      method: 'POST',
      url: '/api/settings/saved-filters',
      headers: { cookie: 'hr_session=u.viewer_tok' },
      payload: {},
    });
    expect(opFilter.statusCode).toBe(200);
    expect(opFilter.json().owner).toBe('user:usr_op');

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/events/bulk/retry',
          headers: { cookie: 'hr_session=u.viewer_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/events/evt_1/replay',
          headers: { cookie: 'hr_session=u.viewer_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sources',
          headers: { cookie: 'hr_session=u.viewer_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    // Operator CANNOT lock/unlock, export secrets, edit settings/limits, or manage users
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sources/src_1/lock',
          headers: { cookie: 'hr_session=u.viewer_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/settings/limits',
          headers: { cookie: 'hr_session=u.viewer_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/sources/export',
          headers: { cookie: 'hr_session=u.viewer_tok' },
        })
      ).statusCode,
    ).toBe(403);

    // DB Admin: lock/unlock/mutations/exports allowed, user management STILL forbidden
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/sources/src_1/lock',
          headers: { cookie: 'hr_session=u.admin_tok' },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/users',
          headers: { cookie: 'hr_session=u.admin_tok' },
        })
      ).statusCode,
    ).toBe(403);

    // Env Admin: exclusively allowed to manage users
    const envToken = createEnvSessionToken(envAuth);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/users',
          headers: { cookie: `hr_session=${envToken}` },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);

    const envFilter = await app.inject({
      method: 'POST',
      url: '/api/settings/saved-filters',
      headers: { cookie: `hr_session=${envToken}` },
      payload: {},
    });
    expect(envFilter.statusCode).toBe(200);
    expect(envFilter.json().owner).toBe('env:rootadmin');
  });
});
