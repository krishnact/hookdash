import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import {
  DEFAULT_ORG_ID,
  DEFAULT_ORG_SLUG,
  SITE_ADMIN_DOMAIN_ID,
  SITE_ADMIN_ORG_ID,
  SITE_ADMIN_ORG_SLUG,
  getUserOrganizationMemberships,
  type OrganizationMembershipSummary,
  type OrganizationRole,
  type OrganizationStatus,
  type SiteAdminRole,
} from './organizations.js';

export type UserRole = 'operator' | 'admin';

export interface ImpersonationState {
  active: true;
  actor_user_id: string;
  actor_username: string;
  actor_role: SiteAdminRole;
  target_organization_id: string;
  target_organization_slug: string;
  target_organization_name: string;
  target_organization_domain_id: string;
  target_role: 'admin' | 'operator';
  started_at: string;
  expires_at: string;
  reason: string | null;
}

export interface AuthConfig {
  username: string;
  password: string;
}

export interface AuthenticatedUser {
  id: string;
  username: string;
  email?: string | null;
  domain_id: string | null;
  display_name: string | null;
  role: UserRole;
  is_env_admin: boolean;
  must_change_password: boolean;
  /** False for SSO-provisioned accounts whose password lives in the identity provider. */
  has_local_password: boolean;
  owner_key: string;
  /** Active organization context (equals impersonated org when impersonating). */
  organization_id: string;
  organization_slug: string;
  organization_name: string;
  organization_domain_id: string;
  organization_status: OrganizationStatus;
  is_site_admin_org: boolean;
  org_role: OrganizationRole;
  memberships?: OrganizationMembershipSummary[];
  impersonation?: ImpersonationState | null;
  /** Legacy field retained for compatibility (operators now access all workspaces inside their org). */
  workspace_ids?: string[];
}

/** Stored in `users.password_hash` for accounts that authenticate only through OIDC/SSO. */
export const OIDC_PASSWORD_SENTINEL = '!oidc!';

export function userHasLocalPassword(passwordHash: string | null | undefined): boolean {
  return Boolean(passwordHash) && passwordHash !== OIDC_PASSWORD_SENTINEL;
}

export const SESSION_COOKIE_NAME = 'hr_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const BCRYPT_ROUNDS = 12;
export const USERNAME_REGEX = /^[a-z0-9][a-z0-9._-]{2,39}$/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validatePassword(password: unknown): string | null {
  if (typeof password !== 'string') return 'Password must be a string.';
  if (password.length < 8) return 'Password must be at least 8 characters long.';
  if (password.length > 128) return 'Password must be at most 128 characters long.';
  return null;
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    return false;
  }
}

/**
 * Load Web UI super-admin credentials from environment variables.
 * Returns null when neither variable is set.
 * Throws if only one of HOOKRELAY_USERNAME / HOOKRELAY_PASSWORD is set.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig | null {
  const rawUsername = env.HOOKRELAY_USERNAME ?? '';
  const username = rawUsername.trim();
  const password = env.HOOKRELAY_PASSWORD ?? '';

  if (!username && !password) {
    return null;
  }

  if (!username || !password) {
    throw new Error(
      'Both HOOKRELAY_USERNAME and HOOKRELAY_PASSWORD must be set to enable env admin authentication.',
    );
  }

  return { username, password };
}

export function buildEnvAdminUser(auth: AuthConfig): AuthenticatedUser {
  return {
    id: `env:${auth.username}`,
    username: auth.username,
    email: null,
    domain_id: SITE_ADMIN_DOMAIN_ID,
    display_name: 'Environment Admin',
    role: 'admin',
    is_env_admin: true,
    must_change_password: false,
    has_local_password: false,
    owner_key: `env:${auth.username.toLowerCase()}`,
    organization_id: SITE_ADMIN_ORG_ID,
    organization_slug: SITE_ADMIN_ORG_SLUG,
    organization_name: 'Site Admin',
    organization_domain_id: SITE_ADMIN_DOMAIN_ID,
    organization_status: 'active',
    is_site_admin_org: true,
    org_role: 'super_admin',
    memberships: [
      {
        organization_id: SITE_ADMIN_ORG_ID,
        organization_slug: SITE_ADMIN_ORG_SLUG,
        organization_name: 'Site Admin',
        organization_domain_id: SITE_ADMIN_DOMAIN_ID,
        is_site_admin: true,
        status: 'active',
        role: 'super_admin',
      },
    ],
    impersonation: null,
    workspace_ids: [],
  };
}

function deriveEnvSessionKey(auth: AuthConfig): Buffer {
  return sha256(`hookrelay-env-session:${auth.username}:${auth.password}`);
}

export function createEnvSessionToken(auth: AuthConfig, ttlMs = SESSION_TTL_MS): string {
  const expiresAt = Date.now() + ttlMs;
  const payload = `e.${expiresAt}`;
  const sig = createHmac('sha256', deriveEnvSessionKey(auth)).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifyEnvSessionToken(token: string, auth: AuthConfig): boolean {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'e') return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return false;
  const expectedSig = createHmac('sha256', deriveEnvSessionKey(auth))
    .update(`e.${parts[1]}`)
    .digest('hex');
  return safeEqual(parts[2], expectedSig);
}

export async function createDbSession(
  db: Pool,
  userId: string,
  ttlMs = SESSION_TTL_MS,
  activeOrganizationId?: string | null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = `u.${randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + ttlMs);
  const id = `sess_${randomBytes(12).toString('hex')}`;
  await db.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, active_organization_id, expires_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [id, userId, tokenHash, activeOrganizationId ?? null, expiresAt.toISOString()],
  );
  return { token, expiresAt };
}

export async function revokeDbSessionByToken(db: Pool, token: string): Promise<void> {
  if (!token.startsWith('u.')) return;
  await db.query('DELETE FROM user_sessions WHERE token_hash = $1', [sha256Hex(token)]).catch(() => {});
}

export async function revokeAllUserSessions(db: Pool, userId: string): Promise<void> {
  await db.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
}

function getCookieSecureFlag(request: FastifyRequest): boolean {
  const forwardedProto = request.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    return forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return request.protocol === 'https';
}

export function setSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  token: string,
  maxAgeSec = Math.floor(SESSION_TTL_MS / 1000),
): void {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: getCookieSecureFlag(request),
    maxAge: maxAgeSec,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
  });
}

/**
 * Validate an HTTP Authorization header against env admin credentials.
 */
export function verifyBasicAuth(header: string | undefined, auth: AuthConfig): boolean {
  const creds = parseBasicAuthHeader(header);
  if (!creds) return false;
  return safeEqual(creds.username, auth.username) && safeEqual(creds.password, auth.password);
}

export function parseBasicAuthHeader(
  header: string | undefined,
): { username: string; password: string } | null {
  if (!header) return null;
  const match = /^Basic\s+(\S+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const sepIndex = decoded.indexOf(':');
  if (sepIndex === -1) return null;
  return {
    username: decoded.slice(0, sepIndex),
    password: decoded.slice(sepIndex + 1),
  };
}

let cachedHasDbUsers: { value: boolean; expiresAt: number } | null = null;

export function invalidateUserCountCache(): void {
  cachedHasDbUsers = null;
}

export async function isAuthEnabled(db: Pool | undefined, envAuth: AuthConfig | null): Promise<boolean> {
  if (envAuth) return true;
  if (!db) return false;
  if (cachedHasDbUsers && Date.now() < cachedHasDbUsers.expiresAt) {
    return cachedHasDbUsers.value;
  }
  try {
    const res = await db.query<{ exists: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM users LIMIT 1) OR
         EXISTS (SELECT 1 FROM oidc_providers WHERE enabled = 1 LIMIT 1)
       ) AS exists`,
    );
    const value = Boolean(res.rows[0]?.exists);
    cachedHasDbUsers = { value, expiresAt: Date.now() + 5_000 };
    return value;
  } catch {
    return false;
  }
}

export function buildAnonymousUser(): AuthenticatedUser {
  return {
    id: 'anon',
    username: 'local',
    email: null,
    domain_id: DEFAULT_ORG_SLUG,
    display_name: 'Local Admin',
    role: 'admin',
    is_env_admin: false,
    must_change_password: false,
    has_local_password: false,
    owner_key: 'anon',
    organization_id: DEFAULT_ORG_ID,
    organization_slug: DEFAULT_ORG_SLUG,
    organization_name: 'Default Organization',
    organization_domain_id: DEFAULT_ORG_SLUG,
    organization_status: 'active',
    is_site_admin_org: true,
    org_role: 'super_admin',
    impersonation: null,
    workspace_ids: [],
  };
}

function mapOrgRoleToLegacyRole(role: OrganizationRole): UserRole {
  return role === 'super_admin' || role === 'admin' ? 'admin' : 'operator';
}

async function hydrateDbUserOrganization(
  db: Pool,
  base: {
    id: string;
    username: string;
    email?: string | null;
    domain_id?: string | null;
    display_name: string | null;
    legacyRole: UserRole;
    must_change_password: boolean;
    has_local_password: boolean;
  },
  session?: {
    tokenHash: string;
    active_organization_id?: string | null;
    impersonated_organization_id?: string | null;
    impersonated_role?: string | null;
    impersonation_started_at?: Date | string | null;
    impersonation_expires_at?: Date | string | null;
    impersonation_reason?: string | null;
  },
): Promise<AuthenticatedUser> {
  let memberships: OrganizationMembershipSummary[] = [];
  try {
    memberships = await getUserOrganizationMemberships(db, base.id);
  } catch {
    memberships = [];
  }

  // Fallback for mocked/legacy rows without organization_memberships yet.
  const activeMembership =
    (session?.active_organization_id
      ? memberships.find((m) => m.organization_id === session.active_organization_id)
      : undefined) ?? memberships[0];

  let organizationId = activeMembership?.organization_id ?? DEFAULT_ORG_ID;
  let organizationSlug = activeMembership?.organization_slug ?? DEFAULT_ORG_SLUG;
  let organizationName = activeMembership?.organization_name ?? 'Default Organization';
  let organizationDomainId = activeMembership?.organization_domain_id ?? base.domain_id ?? DEFAULT_ORG_SLUG;
  let organizationStatus: OrganizationStatus = activeMembership?.status ?? 'active';
  let isSiteAdminOrg = activeMembership?.is_site_admin ?? false;
  let orgRole: OrganizationRole = activeMembership?.role ?? base.legacyRole;
  let impersonation: ImpersonationState | null = null;

  const siteAdminMembership = memberships.find((m) => m.is_site_admin);
  if (session?.impersonated_organization_id && session.impersonated_role && siteAdminMembership) {
    const expMs = session.impersonation_expires_at
      ? new Date(session.impersonation_expires_at).getTime()
      : 0;
    if (expMs > Date.now() && (session.impersonated_role === 'admin' || session.impersonated_role === 'operator')) {
      const targetRes = await db.query<{
        id: string;
        slug: string;
        name: string;
        domain_id: string;
        is_site_admin: number;
        status: string;
      }>(
        `SELECT id, slug, name, domain_id, is_site_admin, status
         FROM organizations
         WHERE id = $1
         LIMIT 1`,
        [session.impersonated_organization_id],
      );
      const target = targetRes.rows[0];
      if (target && Number(target.is_site_admin) !== 1) {
        const startedIso =
          session.impersonation_started_at instanceof Date
            ? session.impersonation_started_at.toISOString()
            : String(session.impersonation_started_at ?? new Date().toISOString());
        const expiresIso = new Date(expMs).toISOString();
        organizationId = target.id;
        organizationSlug = target.slug;
        organizationName = target.name;
        organizationDomainId = target.domain_id;
        organizationStatus = target.status === 'suspended' ? 'suspended' : 'active';
        isSiteAdminOrg = false;
        orgRole = session.impersonated_role;
        impersonation = {
          active: true,
          actor_user_id: base.id,
          actor_username: base.username,
          actor_role: siteAdminMembership.role as SiteAdminRole,
          target_organization_id: target.id,
          target_organization_slug: target.slug,
          target_organization_name: target.name,
          target_organization_domain_id: target.domain_id,
          target_role: session.impersonated_role,
          started_at: startedIso,
          expires_at: expiresIso,
          reason: session.impersonation_reason ?? null,
        };
      }
    } else if (expMs > 0 && expMs <= Date.now()) {
      await db
        .query(
          `UPDATE user_sessions
           SET impersonated_organization_id = NULL,
               impersonated_role = NULL,
               impersonation_started_at = NULL,
               impersonation_expires_at = NULL,
               impersonation_reason = NULL
           WHERE token_hash = $1`,
          [session.tokenHash],
        )
        .catch(() => {});
    }
  }

  return {
    id: base.id,
    username: base.username,
    email: base.email ?? null,
    domain_id: organizationDomainId,
    display_name: base.display_name,
    role: mapOrgRoleToLegacyRole(orgRole),
    is_env_admin: false,
    must_change_password: base.must_change_password,
    has_local_password: base.has_local_password,
    owner_key: `user:${base.id}`,
    organization_id: organizationId,
    organization_slug: organizationSlug,
    organization_name: organizationName,
    organization_domain_id: organizationDomainId,
    organization_status: organizationStatus,
    is_site_admin_org: isSiteAdminOrg,
    org_role: orgRole,
    memberships,
    impersonation,
    workspace_ids: [],
  };
}

async function resolveSessionCookieUser(
  token: string | undefined,
  db: Pool | undefined,
  envAuth: AuthConfig | null,
): Promise<AuthenticatedUser | null> {
  if (!token) return null;

  if (token.startsWith('e.')) {
    if (envAuth && verifyEnvSessionToken(token, envAuth)) {
      return buildEnvAdminUser(envAuth);
    }
    return null;
  }

  if (token.startsWith('u.') && db) {
    const tokenHash = sha256Hex(token);
    const res = await db.query<{
      id: string;
      username: string;
      email?: string | null;
      domain_id: string | null;
      display_name: string | null;
      role: UserRole;
      active: number;
      must_change_password: number;
      password_hash: string;
      active_organization_id?: string | null;
      impersonated_organization_id?: string | null;
      impersonated_role?: string | null;
      impersonation_started_at?: Date | string | null;
      impersonation_expires_at?: Date | string | null;
      impersonation_reason?: string | null;
    }>(
      `SELECT u.id, u.username, u.email, u.domain_id, u.display_name, u.role, u.active,
              u.must_change_password, u.password_hash,
              s.active_organization_id, s.impersonated_organization_id, s.impersonated_role,
              s.impersonation_started_at, s.impersonation_expires_at, s.impersonation_reason
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash],
    );
    const row = res.rows[0];
    if (!row || Number(row.active) !== 1) return null;
    return hydrateDbUserOrganization(
      db,
      {
        id: row.id,
        username: row.username,
        email: row.email ?? null,
        domain_id: row.domain_id ?? null,
        display_name: row.display_name,
        legacyRole: row.role === 'admin' ? 'admin' : 'operator',
        must_change_password: Number(row.must_change_password) === 1,
        has_local_password: userHasLocalPassword(row.password_hash),
      },
      {
        tokenHash,
        active_organization_id: row.active_organization_id,
        impersonated_organization_id: row.impersonated_organization_id,
        impersonated_role: row.impersonated_role,
        impersonation_started_at: row.impersonation_started_at,
        impersonation_expires_at: row.impersonation_expires_at,
        impersonation_reason: row.impersonation_reason,
      },
    );
  }

  return null;
}

export async function authenticateCredentials(
  username: string,
  password: string,
  db: Pool | undefined,
  envAuth: AuthConfig | null,
): Promise<AuthenticatedUser | null> {
  if (envAuth && safeEqual(username, envAuth.username) && safeEqual(password, envAuth.password)) {
    return buildEnvAdminUser(envAuth);
  }

  if (!db) return null;
  const normalized = normalizeUsername(username);
  const res = await db.query<{
    id: string;
    username: string;
    email?: string | null;
    domain_id: string | null;
    display_name: string | null;
    password_hash: string;
    role: UserRole;
    active: number;
    must_change_password: number;
  }>(
    `SELECT id, username, email, domain_id, display_name, password_hash, role, active, must_change_password
     FROM users
     WHERE username = $1`,
    [normalized],
  );
  const row = res.rows[0];
  if (!row || Number(row.active) !== 1) return null;

  const ok = await verifyPassword(password, row.password_hash);
  if (!ok) return null;

  return hydrateDbUserOrganization(db, {
    id: row.id,
    username: row.username,
    email: row.email ?? null,
    domain_id: row.domain_id ?? null,
    display_name: row.display_name,
    legacyRole: row.role === 'admin' ? 'admin' : 'operator',
    must_change_password: Number(row.must_change_password) === 1,
    has_local_password: userHasLocalPassword(row.password_hash),
  });
}

export async function resolveRequestUser(
  request: FastifyRequest,
  db: Pool | undefined,
  envAuth: AuthConfig | null,
): Promise<AuthenticatedUser | null> {
  const cookieToken = (request as FastifyRequest & { cookies?: Record<string, string | undefined> })
    .cookies?.[SESSION_COOKIE_NAME];
  let user: AuthenticatedUser | null = null;
  if (cookieToken) {
    user = await resolveSessionCookieUser(cookieToken, db, envAuth);
  }

  if (!user) {
    const creds = parseBasicAuthHeader(request.headers.authorization);
    if (creds) {
      user = await authenticateCredentials(creds.username, creds.password, db, envAuth);
    }
  }

  if (user && db && !user.is_env_admin && user.id !== 'anon' && user.role !== 'admin') {
    try {
      const wsRes = await db.query<{ workspace_id: string }>(
        'SELECT workspace_id FROM user_workspaces WHERE user_id = $1',
        [user.id],
      );
      user.workspace_ids = wsRes.rows.map((r) => r.workspace_id);
    } catch {
      user.workspace_ids = [];
    }
  }

  return user;
}

/**
 * Determine whether a request should bypass authentication.
 * Webhook ingestion, health checks, CORS preflight, and auth endpoints remain open.
 */
export function isPublicRoute(method: string, routeUrl: string | undefined): boolean {
  if (method === 'OPTIONS') {
    return true;
  }
  if (
    (routeUrl === '/webhook/:source' ||
      routeUrl === '/webhook/:workspace/:source' ||
      routeUrl === '/webhook/:organization/:workspace/:source' ||
      routeUrl === '/webhook/pool/:source') &&
    (method === 'POST' || method === 'GET')
  ) {
    return true;
  }
  if (
    (routeUrl === '/api/health' || routeUrl === '/healthz' || routeUrl === '/readyz') &&
    (method === 'GET' || method === 'HEAD')
  ) {
    return true;
  }
  if (routeUrl === '/metrics' && (method === 'GET' || method === 'HEAD')) {
    return true;
  }
  if (
    routeUrl === '/api/auth/login' ||
    routeUrl === '/api/auth/logout' ||
    routeUrl === '/api/auth/me' ||
    routeUrl === '/api/auth/oidc/providers' ||
    routeUrl === '/api/auth/oidc/:slug/start' ||
    routeUrl === '/api/auth/oidc/:slug/callback' ||
    routeUrl === '/api/invitations/:token' ||
    routeUrl === '/api/invitations/:token/accept'
  ) {
    return true;
  }
  return false;
}

function isProtectedPath(url: string): boolean {
  const path = url.split('?')[0];
  return path.startsWith('/api/');
}

function checkAuthorization(
  user: AuthenticatedUser,
  method: string,
  url: string,
): { ok: true } | { ok: false; error: string } {
  const path = url.split('?')[0];

  // Always allow exiting impersonation, switching organizations, and changing own password.
  if (path === '/api/admin/impersonation' && method === 'DELETE') {
    if (user.impersonation?.active || user.is_site_admin_org) {
      return { ok: true };
    }
    return { ok: false, error: 'Site Admin access required.' };
  }
  if (path === '/api/auth/change-password' || path === '/api/auth/switch-organization') {
    return { ok: true };
  }

  // Block access to suspended organizations (site_admin can still inspect via /api/admin/*).
  if (user.organization_status === 'suspended' && !user.is_site_admin_org && !path.startsWith('/api/admin/')) {
    return { ok: false, error: 'This organization is suspended. Contact your site administrator.' };
  }

  // Per-user saved filters are available to all active roles.
  if (path === '/api/settings/saved-filters' || path.startsWith('/api/settings/saved-filters/')) {
    return { ok: true };
  }

  // Global user & OIDC provider management require site_admin super_admin (or admin for OIDC).
  if (path === '/api/users' || path.startsWith('/api/users/')) {
    if (!user.is_env_admin && !(user.is_site_admin_org && user.org_role === 'super_admin')) {
      return { ok: false, error: 'Only a Site Admin Super Admin can manage global users.' };
    }
    return { ok: true };
  }
  if (path === '/api/oidc-providers' || path.startsWith('/api/oidc-providers/')) {
    if (!user.is_site_admin_org) {
      return { ok: false, error: 'Site Admin access required to manage SSO providers.' };
    }
    if (method !== 'GET' && method !== 'HEAD' && user.org_role !== 'super_admin' && user.org_role !== 'admin') {
      return { ok: false, error: 'Site Admin role required to modify SSO providers.' };
    }
    return { ok: true };
  }

  // Site Admin APIs (strictly blocked while impersonating).
  if (path === '/api/admin' || path.startsWith('/api/admin/')) {
    if (!user.is_site_admin_org) {
      return { ok: false, error: 'Site Admin organization access required.' };
    }
    if (path === '/api/admin/impersonation' && method === 'POST') {
      return { ok: true }; // super_admin, admin, and support may impersonate
    }
    if (method === 'GET' || method === 'HEAD') {
      return { ok: true };
    }
    if (user.org_role === 'support') {
      return { ok: false, error: 'Support role is read-only in Site Admin. Use impersonation to act inside an organization.' };
    }
    if (method === 'DELETE' && /^\/api\/admin\/organizations\/[^/]+$/.test(path) && user.org_role !== 'super_admin') {
      return { ok: false, error: 'Only a Site Admin Super Admin can delete organizations.' };
    }
    return { ok: true };
  }

  // Platform settings & system drain/resume are strictly site_admin-only.
  if (
    path === '/api/settings' ||
    path.startsWith('/api/settings/') ||
    path === '/api/system' ||
    path.startsWith('/api/system/')
  ) {
    if (!user.is_site_admin_org) {
      return { ok: false, error: 'Platform settings are restricted to Site Admin.' };
    }
    if (method !== 'GET' && method !== 'HEAD' && user.org_role === 'support') {
      return { ok: false, error: 'Support role cannot modify platform settings.' };
    }
    return { ok: true };
  }

  // Organization member/invitation/pool-subscription/audit routes enforce granular checks inside handlers too.
  if (/^\/api\/organizations\/[^/]+(\/.*)?$/.test(path)) {
    return { ok: true };
  }

  // Secrets-bearing exports/imports & lock/unlock require org admin (or site_admin super_admin/admin).
  if (
    path === '/api/sources/export' ||
    path === '/api/sources/import' ||
    path === '/api/endpoints/export' ||
    path === '/api/endpoints/import' ||
    path === '/api/routers/export' ||
    path === '/api/routers/import' ||
    /^\/api\/routers\/[^/]+\/export$/.test(path) ||
    path === '/api/backup/export' ||
    /^\/api\/(sources|endpoints|routers)\/[^/]+\/(lock|unlock)$/.test(path)
  ) {
    if (user.role !== 'admin') {
      return { ok: false, error: 'Admin role required.' };
    }
    return { ok: true };
  }

  // Read-only routes are allowed for all roles inside their active organization.
  if (method === 'GET' || method === 'HEAD') {
    return { ok: true };
  }

  // Site Admin support role is read-only unless impersonating a standard organization.
  if (user.is_site_admin_org && user.org_role === 'support') {
    return { ok: false, error: 'Support role is read-only. Impersonate an organization to make changes.' };
  }

  // Operators may retry/replay/cancel events and create/edit/delete unlocked sources & endpoints.
  const operatorAllowedWrite =
    (method === 'POST' && /^\/api\/events\/[^/]+\/replay$/.test(path)) ||
    (method === 'POST' && (path === '/api/events/bulk/retry' || path === '/api/events/bulk/cancel')) ||
    (method === 'POST' && path === '/api/endpoints/transform/preview') ||
    (method === 'POST' && /^\/api\/endpoints\/[^/]+\/test$/.test(path)) ||
    ((method === 'POST' || method === 'PUT' || method === 'DELETE') &&
      (path === '/api/sources' ||
        /^\/api\/sources\/[^/]+$/.test(path) ||
        path === '/api/endpoints' ||
        /^\/api\/endpoints\/[^/]+$/.test(path)));

  if (operatorAllowedWrite) {
    return { ok: true };
  }

  // All other mutations require admin role.
  if (user.role !== 'admin') {
    return { ok: false, error: 'Admin role required for this action.' };
  }
  return { ok: true };
}

/**
 * Create a Fastify onRequest hook that enforces session cookie / Basic Auth
 * and centralized default-deny RBAC (`operator` vs `admin` vs `env_admin`).
 */
export function createAuthHook(envAuth: AuthConfig | null, db?: Pool) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const routeUrl = request.routeOptions?.url;
    if (isPublicRoute(request.method, routeUrl)) {
      return;
    }

    // Never block static SPA HTML/assets so browsers can render the Login page
    if (!isProtectedPath(request.url)) {
      return;
    }

    const enabled = await isAuthEnabled(db, envAuth);
    if (!enabled) {
      request.authUser = buildAnonymousUser();
      return;
    }

    const user = await resolveRequestUser(request, db, envAuth);
    if (!user) {
      // Only send WWW-Authenticate when the client used an Authorization header
      // (keeps curl -u working without triggering a browser Basic Auth popup).
      if (request.headers.authorization) {
        reply.header('WWW-Authenticate', 'Basic realm="hookrelay", charset="UTF-8"');
      }
      await reply.status(401).send({ error: 'Authentication required' });
      return;
    }

    request.authUser = user;

    const authz = checkAuthorization(user, request.method, request.url);
    if (!authz.ok) {
      await reply.status(403).send({ error: authz.error });
    }
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}
