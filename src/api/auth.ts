import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getUserOrganizationMemberships } from '../organizations.js';
import {
  authenticateCredentials,
  buildAnonymousUser,
  clearSessionCookie,
  createDbSession,
  createEnvSessionToken,
  hashPassword,
  isAuthEnabled,
  loadAuthConfig,
  resolveRequestUser,
  revokeAllUserSessions,
  revokeDbSessionByToken,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  sha256Hex,
  validatePassword,
  verifyPassword,
  OIDC_PASSWORD_SENTINEL,
} from '../auth.js';

const loginSchema = z.object({
  username: z.string().min(1, 'Username is required').max(100),
  password: z.string().min(1, 'Password is required').max(200),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1, 'Current password is required').max(200),
  new_password: z.string().min(8, 'New password must be at least 8 characters').max(128),
});

const switchOrgSchema = z.object({
  organization_id: z.string().trim().min(1),
});

// Simple per-IP login brute-force protection (10 failed attempts / 15 min)
const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFailures = new Map<string, { count: number; resetAt: number }>();

function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry || now >= entry.resetAt) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= MAX_LOGIN_FAILURES) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry || now >= entry.resetAt) {
    loginFailures.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count++;
  }
}

export const authRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/auth/me — returns current auth state without triggering 401
  fastify.get('/me', async (request) => {
    const envAuth = loadAuthConfig();
    const enabled = await isAuthEnabled(db, envAuth);
    if (!enabled) {
      return {
        auth_enabled: false,
        env_admin_configured: Boolean(envAuth),
        authenticated: true,
        user: buildAnonymousUser(),
      };
    }

    const user = await resolveRequestUser(request, db, envAuth);
    return {
      auth_enabled: true,
      env_admin_configured: Boolean(envAuth),
      authenticated: Boolean(user),
      user,
    };
  });

  // Returns only the active organization's domain profile (domain_id is organization-owned).
  fastify.get('/domain-profiles', async (request) => {
    const user = request.authUser;
    if (!user || !user.organization_domain_id) {
      return { profiles: [] };
    }
    return {
      profiles: [{ display_name: user.organization_name, domain_id: user.organization_domain_id }],
    };
  });

  // POST /api/auth/switch-organization — switches the session's active organization (must be a member)
  fastify.post('/switch-organization', async (request, reply) => {
    const user = request.authUser;
    if (!user || user.is_env_admin || user.id === 'anon') {
      return reply.status(400).send({ error: 'Organization switching requires a local user session.' });
    }
    if (user.impersonation?.active) {
      return reply.status(409).send({ error: 'Exit impersonation before switching organizations.' });
    }

    const parsed = switchOrgSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'organization_id is required.' });
    }

    const memberships = await getUserOrganizationMemberships(db, user.id);
    const target = memberships.find(
      (m) =>
        m.organization_id === parsed.data.organization_id ||
        m.organization_slug.toLowerCase() === parsed.data.organization_id.toLowerCase(),
    );
    if (!target) {
      return reply.status(403).send({ error: 'You are not a member of that organization.' });
    }

    const cookieToken = (request as typeof request & { cookies?: Record<string, string | undefined> })
      .cookies?.[SESSION_COOKIE_NAME];
    if (!cookieToken || !cookieToken.startsWith('u.')) {
      return reply.status(400).send({ error: 'An interactive browser session is required to switch organizations.' });
    }

    await db.query(
      'UPDATE user_sessions SET active_organization_id = $1 WHERE token_hash = $2 AND user_id = $3',
      [target.organization_id, sha256Hex(cookieToken), user.id],
    );
    return { ok: true, organization_id: target.organization_id, organization_slug: target.organization_slug };
  });

  // Organization domain IDs are managed by Site Admin, not individual users.
  fastify.put('/profile', async (_request, reply) => {
    return reply.status(403).send({
      error: 'Domain IDs belong to Organizations and can only be edited by Site Admin.',
    });
  });

  // POST /api/auth/login — authenticates env admin or local DB user and sets HttpOnly session cookie
  fastify.post('/login', async (request, reply) => {
    const ip = request.ip || 'unknown';
    const rl = checkLoginRateLimit(ip);
    if (!rl.allowed) {
      return reply
        .header('Retry-After', String(rl.retryAfterSec))
        .status(429)
        .send({ error: `Too many failed login attempts. Try again in ${rl.retryAfterSec}s.` });
    }

    const parsed = loginSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const envAuth = loadAuthConfig();
    const user = await authenticateCredentials(
      parsed.data.username,
      parsed.data.password,
      db,
      envAuth,
    );

    if (!user) {
      recordLoginFailure(ip);
      return reply.status(401).send({ error: 'Invalid username or password.' });
    }

    loginFailures.delete(ip);

    if (user.is_env_admin && envAuth) {
      const token = createEnvSessionToken(envAuth);
      setSessionCookie(request, reply, token);
    } else {
      await db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
      const { token } = await createDbSession(db, user.id);
      setSessionCookie(request, reply, token);
    }

    return { ok: true, user };
  });

  // POST /api/auth/logout — revokes DB session and clears cookie
  fastify.post('/logout', async (request, reply) => {
    const cookieToken = (request as typeof request & { cookies?: Record<string, string | undefined> })
      .cookies?.[SESSION_COOKIE_NAME];
    if (cookieToken) {
      await revokeDbSessionByToken(db, cookieToken);
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  // POST /api/auth/change-password — allows any authenticated DB user to change their own password
  fastify.post('/change-password', async (request, reply) => {
    const envAuth = loadAuthConfig();
    const user = request.authUser ?? (await resolveRequestUser(request, db, envAuth));
    if (!user) {
      return reply.status(401).send({ error: 'Authentication required.' });
    }
    if (user.is_env_admin || user.id === 'anon') {
      return reply.status(400).send({
        error: 'The env-defined admin password is managed via HOOKRELAY_PASSWORD in .env.',
      });
    }

    const parsed = changePasswordSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const pwdErr = validatePassword(parsed.data.new_password);
    if (pwdErr) {
      return reply.status(400).send({ error: pwdErr });
    }

    const res = await db.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1 AND active = 1',
      [user.id],
    );
    const row = res.rows[0];
    if (!row) {
      return reply.status(404).send({ error: 'User not found.' });
    }
    if (row.password_hash === OIDC_PASSWORD_SENTINEL) {
      return reply.status(400).send({
        error: 'SSO accounts do not have a local password. Manage your password in your identity provider.',
      });
    }

    const currentValid = await verifyPassword(parsed.data.current_password, row.password_hash);
    if (!currentValid) {
      return reply.status(400).send({ error: 'Current password is incorrect.' });
    }

    const nextHash = await hashPassword(parsed.data.new_password);
    await db.query(
      `UPDATE users
       SET password_hash = $1, must_change_password = 0, updated_at = NOW()
       WHERE id = $2`,
      [nextHash, user.id],
    );

    // Revoke all old sessions, then issue a fresh session for this browser
    await revokeAllUserSessions(db, user.id);
    const { token } = await createDbSession(db, user.id);
    setSessionCookie(request, reply, token);

    return { ok: true };
  });
};
