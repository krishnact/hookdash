import { describe, it, expect, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import {
  DEFAULT_WORKSPACE_ID,
  hasWorkspaceAccess,
  WORKSPACE_SLUG_REGEX,
} from '../src/workspaces.js';
import { isPublicRoute, type AuthenticatedUser } from '../src/auth.js';
import { SourceTokenCache } from '../src/ingestion/token-cache.js';
import {
  resetAuthTokenCacheForTests,
  verifySourceAuthToken,
} from '../src/auth-tokens.js';

describe('Workspaces / Projects', () => {
  it('validates workspace slugs strictly for safe webhook URL prefixes', () => {
    expect(WORKSPACE_SLUG_REGEX.test('default')).toBe(true);
    expect(WORKSPACE_SLUG_REGEX.test('billing-prod')).toBe(true);
    expect(WORKSPACE_SLUG_REGEX.test('team2')).toBe(true);

    expect(WORKSPACE_SLUG_REGEX.test('')).toBe(false);
    expect(WORKSPACE_SLUG_REGEX.test('-bad')).toBe(false);
    expect(WORKSPACE_SLUG_REGEX.test('BadCase')).toBe(false);
    expect(WORKSPACE_SLUG_REGEX.test('has/slash')).toBe(false);
    expect(WORKSPACE_SLUG_REGEX.test('has space')).toBe(false);
  });

  it('keeps both /webhook/:source and /webhook/:workspace/:source public', () => {
    expect(isPublicRoute('POST', '/webhook/:source')).toBe(true);
    expect(isPublicRoute('POST', '/webhook/:workspace/:source')).toBe(true);
    expect(isPublicRoute('GET', '/webhook/:source')).toBe(true);
    expect(isPublicRoute('GET', '/webhook/:workspace/:source')).toBe(true);
    expect(isPublicRoute('DELETE', '/webhook/:workspace/:source')).toBe(false);
  });

  it('enforces optional operator workspace assignments while keeping admins unrestricted', () => {
    const adminUser: AuthenticatedUser = {
      id: 'u1',
      username: 'admin1',
      display_name: null,
      role: 'admin',
      is_env_admin: false,
      must_change_password: false,
      has_local_password: true,
      owner_key: 'user:u1',
      workspace_ids: ['ws_a'], // ignored for admins
    };
    const envAdmin: AuthenticatedUser = {
      id: 'env:root',
      username: 'root',
      display_name: null,
      role: 'admin',
      is_env_admin: true,
      must_change_password: false,
      has_local_password: false,
      owner_key: 'env:root',
      workspace_ids: [],
    };
    const unrestrictedOp: AuthenticatedUser = {
      id: 'u2',
      username: 'op1',
      display_name: null,
      role: 'operator',
      is_env_admin: false,
      must_change_password: false,
      has_local_password: true,
      owner_key: 'user:u2',
      workspace_ids: [],
    };
    const restrictedOp: AuthenticatedUser = {
      id: 'u3',
      username: 'op2',
      display_name: null,
      role: 'operator',
      is_env_admin: false,
      must_change_password: false,
      has_local_password: true,
      owner_key: 'user:u3',
      workspace_ids: ['ws_billing'],
    };

    expect(hasWorkspaceAccess(adminUser, DEFAULT_WORKSPACE_ID)).toBe(true);
    expect(hasWorkspaceAccess(envAdmin, 'ws_other')).toBe(true);
    expect(hasWorkspaceAccess(unrestrictedOp, 'ws_other')).toBe(true);
    expect(hasWorkspaceAccess(restrictedOp, 'ws_billing')).toBe(true);
    expect(hasWorkspaceAccess(restrictedOp, 'ws_other')).toBe(false);
    expect(hasWorkspaceAccess(restrictedOp, DEFAULT_WORKSPACE_ID)).toBe(false);
  });

  describe('Workspace-scoped auth token verification', () => {
    const prodToken = 'hdt_prod_only_secret_123';
    const stagingToken = 'hdt_staging_only_secret_456';
    const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

    beforeEach(() => {
      resetAuthTokenCacheForTests();
    });

    it('isolates identical source names across workspaces in verifySourceAuthToken', async () => {
      const mockPool = {
        query: async (sql: string) => {
          if (sql.includes('UPDATE auth_tokens')) return { rows: [] };
          return {
            rows: [
              {
                workspace_slug: 'prod',
                source_name: 'stripe',
                token_id: 'tok_prod',
                token_name: 'Prod Token',
                token_hash: sha(prodToken),
                active: 1,
                expires_at: null,
              },
              {
                workspace_slug: 'staging',
                source_name: 'stripe',
                token_id: 'tok_stage',
                token_name: 'Staging Token',
                token_hash: sha(stagingToken),
                active: 1,
                expires_at: null,
              },
            ],
          };
        },
      } as unknown as Pool;

      // Correct token for matching workspace succeeds
      expect((await verifySourceAuthToken(mockPool, 'stripe', { authorization: `Bearer ${prodToken}` }, 'prod')).allowed).toBe(true);
      expect((await verifySourceAuthToken(mockPool, 'stripe', { authorization: `Bearer ${stagingToken}` }, 'staging')).allowed).toBe(true);

      // Cross-workspace token MUST fail
      expect((await verifySourceAuthToken(mockPool, 'stripe', { authorization: `Bearer ${prodToken}` }, 'staging')).allowed).toBe(false);
      expect((await verifySourceAuthToken(mockPool, 'stripe', { authorization: `Bearer ${stagingToken}` }, 'prod')).allowed).toBe(false);

      // Open default workspace with same source name stays open
      expect((await verifySourceAuthToken(mockPool, 'stripe', {}, 'default')).allowed).toBe(true);
    });

    it('isolates identical source names across workspaces in SourceTokenCache', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'hookrelay-ws-tokencache-'));
      try {
        const mockPool = {
          query: async () => ({
            rows: [
              {
                workspace_slug: 'prod',
                source_name: 'stripe',
                token_hash: sha(prodToken),
                expires_at: null,
              },
            ],
          }),
        } as unknown as Pool;

        const cache = new SourceTokenCache(mockPool, tmpDir);
        await cache.refresh();

        expect(cache.verify('stripe', { authorization: `Bearer ${prodToken}` }, 'prod').allowed).toBe(true);
        expect(cache.verify('stripe', {}, 'prod').allowed).toBe(false);
        expect(cache.verify('stripe', {}, 'staging').allowed).toBe(true);

        // Cold unloaded cache returns 503 unavailable (never silently fails open)
        const coldDir = mkdtempSync(join(tmpdir(), 'hookrelay-ws-cold-'));
        try {
          const coldCache = new SourceTokenCache(mockPool, coldDir);
          const coldRes = coldCache.verify('stripe', {}, 'prod');
          expect(coldRes.allowed).toBe(false);
          expect(coldRes.policy).toBe('unavailable');
          expect(coldRes.httpStatus).toBe(503);
        } finally {
          rmSync(coldDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
