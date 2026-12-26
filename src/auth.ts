import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

export type UserRole = 'operator' | 'admin';

export interface AuthConfig {
  username: string;
  password: string;
}

export interface AuthenticatedUser {
  id: string;
  username: string;
  domain_id: string | null;
  display_name: string | null;
  role: UserRole;
  is_env_admin: boolean;
  must_change_password: boolean;
  /** False for SSO-provisioned accounts whose password lives in the identity provider. */
  has_local_password: boolean;
  owner_key: string;
  /** Explicit assigned workspace IDs for operators (empty = access to all workspaces). */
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
    domain_id: null,
    display_name: 'Environment Admin',
    role: 'admin',
    is_env_admin: true,
    must_change_password: false,
    has_local_password: false,
    owner_key: `env:${auth.username.toLowerCase()}`,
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
): Promise<{ token: string; expiresAt: Date }> {
  const token = `u.${randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + ttlMs);
  const id = `sess_${randomBytes(12).toString('hex')}`;
  await db.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4::timestamptz)`,
    [id, userId, tokenHash, expiresAt.toISOString()],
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
    domain_id: null,
    display_name: 'Local Admin',
    role: 'admin',
    is_env_admin: false,
    must_change_password: false,
    has_local_password: false,
    owner_key: 'anon',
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
    const res = await db.query<{
      id: string;
      username: string;
      domain_id: string;
      display_name: string | null;
      role: UserRole;
      active: number;
      must_change_password: number;
      password_hash: string;
    }>(
      `SELECT u.id, u.username, u.domain_id, u.display_name, u.role, u.active, u.must_change_password, u.password_hash
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [sha256Hex(token)],
    );
    const row = res.rows[0];
    if (!row || Number(row.active) !== 1) return null;
    return {
      id: row.id,
      username: row.username,
      domain_id: row.domain_id ?? null,
      display_name: row.display_name,
      role: row.role === 'admin' ? 'admin' : 'operator',
      is_env_admin: false,
      must_change_password: Number(row.must_change_password) === 1,
      has_local_password: userHasLocalPassword(row.password_hash),
      owner_key: `user:${row.id}`,
    };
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
    domain_id: string;
    display_name: string | null;
    password_hash: string;
    role: UserRole;
    active: number;
    must_change_password: number;
  }>(
    `SELECT id, username, domain_id, display_name, password_hash, role, active, must_change_password
     FROM users
     WHERE username = $1`,
    [normalized],
  );
  const row = res.rows[0];
  if (!row || Number(row.active) !== 1) return null;

  const ok = await verifyPassword(password, row.password_hash);
  if (!ok) return null;

  return {
    id: row.id,
    username: row.username,
    domain_id: row.domain_id ?? null,
    display_name: row.display_name,
    role: row.role === 'admin' ? 'admin' : 'operator',
    is_env_admin: false,
    must_change_password: Number(row.must_change_password) === 1,
    has_local_password: userHasLocalPassword(row.password_hash),
    owner_key: `user:${row.id}`,
  };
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
    (routeUrl === '/webhook/:source' || routeUrl === '/webhook/:workspace/:source') &&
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
    routeUrl === '/api/auth/oidc/:slug/callback'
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

  // User & SSO provider management are strictly reserved for the env-defined super-admin
  if (
    path === '/api/users' ||
    path.startsWith('/api/users/') ||
    path === '/api/oidc-providers' ||
    path.startsWith('/api/oidc-providers/')
  ) {
    if (!user.is_env_admin) {
      return { ok: false, error: 'Only the env-defined admin can manage users and SSO providers.' };
    }
    return { ok: true };
  }

  // Own password change (DB users only; enforced inside handler for env admin message)
  if (path === '/api/auth/change-password') {
    return { ok: true };
  }
  if (path === '/api/auth/profile' && method === 'PUT') {
    return { ok: true };
  }

  // Per-user saved filters are available to both operator and admin roles
  if (path === '/api/settings/saved-filters' || path.startsWith('/api/settings/saved-filters/')) {
    return { ok: true };
  }

  // Secrets-bearing exports/imports & lock/unlock require admin role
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

  // Read-only routes are allowed for both operator and admin
  if (method === 'GET' || method === 'HEAD') {
    return { ok: true };
  }

  // Operators may retry/replay/cancel events and create/edit/delete unlocked sources & endpoints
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

  // All other mutations require admin role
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
