import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { OIDC_PASSWORD_SENTINEL, type UserRole } from './auth.js';

export { OIDC_PASSWORD_SENTINEL };

export const OIDC_PROVIDER_TYPES = [
  'zitadel',
  'authentik',
  'keycloak',
  'google',
  'microsoft',
  'okta',
  'auth0',
  'gitlab',
  'oidc',
] as const;

export type OidcProviderType = (typeof OIDC_PROVIDER_TYPES)[number];

export const OIDC_TX_COOKIE_NAME = 'hr_oidc_tx';
export const OIDC_TX_TTL_MS = 10 * 60 * 1000;

export interface OidcProviderRow {
  id: string;
  slug: string;
  name: string;
  provider_type: OidcProviderType;
  issuer_url: string;
  client_id: string;
  client_secret: string | null;
  scopes: string;
  default_role: UserRole;
  admin_claim: string | null;
  admin_claim_value: string | null;
  auto_create_users: number;
  enabled: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface OidcTransaction {
  slug: string;
  state: string;
  nonce: string;
  code_verifier: string;
  exp: number;
}

const FALLBACK_TX_SECRET = randomBytes(32);

function getTxSigningKey(): Buffer {
  const envSeed = process.env.HOOKRELAY_PASSWORD || process.env.OIDC_STATE_SECRET || '';
  if (envSeed) {
    return createHmac('sha256', envSeed).update('hookrelay-oidc-tx-key').digest();
  }
  return FALLBACK_TX_SECRET;
}

export function signOidcTx(tx: OidcTransaction): string {
  const payload = Buffer.from(JSON.stringify(tx), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getTxSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyOidcTx(raw: string | undefined): OidcTransaction | null {
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = createHmac('sha256', getTxSigningKey()).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as OidcTransaction;
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() >= parsed.exp) return null;
    if (!parsed.slug || !parsed.state || !parsed.nonce || !parsed.code_verifier) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function resolveExternalOrigin(request: FastifyRequest): string {
  const fwdProto = request.headers['x-forwarded-proto'];
  const proto =
    typeof fwdProto === 'string' && fwdProto.trim()
      ? fwdProto.split(',')[0].trim().toLowerCase()
      : request.protocol || 'http';

  const fwdHost = request.headers['x-forwarded-host'];
  const host =
    typeof fwdHost === 'string' && fwdHost.trim()
      ? fwdHost.split(',')[0].trim()
      : request.headers.host || 'localhost:9090';

  return `${proto}://${host}`;
}

export function buildOidcCallbackUrl(request: FastifyRequest, slug: string): string {
  return `${resolveExternalOrigin(request)}/api/auth/oidc/${encodeURIComponent(slug)}/callback`;
}

export async function discoverOidcConfig(provider: Pick<OidcProviderRow, 'issuer_url' | 'client_id' | 'client_secret'>) {
  const issuer = new URL(provider.issuer_url.trim());
  const allowInsecure = issuer.protocol === 'http:';
  const clientAuth =
    provider.client_secret && provider.client_secret.trim().length > 0
      ? oidc.ClientSecretBasic(provider.client_secret.trim())
      : oidc.None();

  return oidc.discovery(
    issuer,
    provider.client_id.trim(),
    undefined,
    clientAuth,
    allowInsecure ? { execute: [oidc.allowInsecureRequests] } : undefined,
  );
}

/**
 * Resolve a user's HookRelay role from OIDC ID token / UserInfo claims.
 * Supports:
 * - plain string claim:      { role: "hookrelay-admin" }
 * - string array claim:      { groups: ["dev", "hookrelay-admin"] }
 * - Zitadel role object map: { "urn:zitadel:iam:org:project:roles": { "hookrelay-admin": { ... } } }
 * - dotted nested paths:     { "realm_access": { "roles": ["admin"] } }
 */
export function resolveRoleFromClaims(
  claims: Record<string, unknown>,
  defaultRole: UserRole,
  adminClaim: string | null | undefined,
  adminClaimValue: string | null | undefined,
): UserRole {
  const claimName = adminClaim?.trim();
  const expected = adminClaimValue?.trim();
  if (!claimName || !expected) return defaultRole;

  // Prefer literal key first (critical for Zitadel URNs containing `:` and `.`)
  let value: unknown = Object.prototype.hasOwnProperty.call(claims, claimName)
    ? claims[claimName]
    : undefined;

  if (value === undefined && claimName.includes('.')) {
    let cursor: unknown = claims;
    for (const part of claimName.split('.')) {
      if (cursor && typeof cursor === 'object' && Object.prototype.hasOwnProperty.call(cursor, part)) {
        cursor = (cursor as Record<string, unknown>)[part];
      } else {
        cursor = undefined;
        break;
      }
    }
    value = cursor;
  }

  if (typeof value === 'string' && value === expected) return 'admin';
  if (Array.isArray(value) && value.some((item) => String(item) === expected)) return 'admin';
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Object.prototype.hasOwnProperty.call(value, expected)) return 'admin';
  }

  return defaultRole;
}

export function sanitizeOidcUsername(raw: string): string {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 32);

  if (base.length >= 3) return base;
  return `sso-${randomBytes(3).toString('hex')}`;
}
