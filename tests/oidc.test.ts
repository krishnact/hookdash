import { describe, it, expect } from 'vitest';
import {
  resolveRoleFromClaims,
  sanitizeOidcUsername,
  signOidcTx,
  verifyOidcTx,
} from '../src/oidc.js';
import { isPublicRoute } from '../src/auth.js';

describe('OIDC helpers (Zitadel, Keycloak, Authentik, generic OIDC)', () => {
  it('maps roles from Zitadel URN object maps, arrays, nested paths, and plain strings', () => {
    // Zitadel role object map
    expect(
      resolveRoleFromClaims(
        { 'urn:zitadel:iam:org:project:roles': { 'hookrelay-admin': { '12345': 'example.org' } } },
        'operator',
        'urn:zitadel:iam:org:project:roles',
        'hookrelay-admin',
      ),
    ).toBe('admin');

    // Authentik / Okta / GitLab groups array
    expect(
      resolveRoleFromClaims(
        { groups: ['developers', 'hookrelay-admins'] },
        'operator',
        'groups',
        'hookrelay-admins',
      ),
    ).toBe('admin');

    // Keycloak nested realm_access.roles
    expect(
      resolveRoleFromClaims(
        { realm_access: { roles: ['offline_access', 'hookrelay-admin'] } },
        'operator',
        'realm_access.roles',
        'hookrelay-admin',
      ),
    ).toBe('admin');

    // Non-matching claim falls back to default_role
    expect(
      resolveRoleFromClaims(
        { groups: ['readers'] },
        'operator',
        'groups',
        'hookrelay-admins',
      ),
    ).toBe('operator');
  });

  it('signs, verifies, rejects tampered, and rejects expired OIDC transaction cookies', () => {
    const valid = signOidcTx({
      slug: 'zitadel',
      state: 'st_1',
      nonce: 'n_1',
      code_verifier: 'v_1',
      exp: Date.now() + 60_000,
    });
    expect(verifyOidcTx(valid)?.slug).toBe('zitadel');
    expect(verifyOidcTx(`${valid}x`)).toBeNull();

    const expired = signOidcTx({
      slug: 'zitadel',
      state: 'st_2',
      nonce: 'n_2',
      code_verifier: 'v_2',
      exp: Date.now() - 1000,
    });
    expect(verifyOidcTx(expired)).toBeNull();
  });

  it('sanitizes OIDC usernames and preserves email addresses', () => {
    expect(sanitizeOidcUsername('Alice.Smith@example.com')).toBe('alice.smith@example.com');
    expect(sanitizeOidcUsername('Alice+Dev@Example.COM')).toBe('alice+dev@example.com');
    expect(sanitizeOidcUsername('a')).toMatch(/^sso-[0-9a-f]{6}$/);
  });

  it('exposes only OIDC login endpoints publicly while keeping provider CRUD protected', () => {
    expect(isPublicRoute('GET', '/api/auth/oidc/providers')).toBe(true);
    expect(isPublicRoute('GET', '/api/auth/oidc/:slug/start')).toBe(true);
    expect(isPublicRoute('GET', '/api/auth/oidc/:slug/callback')).toBe(true);
    expect(isPublicRoute('GET', '/api/oidc-providers')).toBe(false);
    expect(isPublicRoute('POST', '/api/oidc-providers')).toBe(false);
  });
});
