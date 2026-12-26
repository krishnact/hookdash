import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { invalidateRouteCache } from '../routing.js';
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

const updateProfileSchema = z.object({
  domain_id: z.string().trim().min(3).max(64).regex(
    /^[a-z0-9][a-z0-9._-]*$/i,
    'Domain ID must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens.',
  ),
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

  fastify.get('/domain-profiles', async () => {
    const res = await db.query(
      `SELECT display_name, domain_id
       FROM users
       ORDER BY display_name ASC NULLS LAST, domain_id ASC`,
    );
    return { profiles: res.rows };
  });

  fastify.put('/profile', async (request, reply) => {
    const user = request.authUser;
    if (!user || user.is_env_admin || user.id === 'anon') {
      return reply.status(400).send({ error: 'A local user profile is required to configure a domain ID.' });
    }

    const parsed = updateProfileSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const domainId = parsed.data.domain_id.toLowerCase();
    const affected = await db.query<{ workspace_id: string }>(
      `SELECT DISTINCT workspace_id
       FROM endpoints
       WHERE domain_id = (SELECT domain_id FROM users WHERE id = $1)`,
      [user.id],
    );
    try {
      const updated = await db.query<{ domain_id: string }>(
        `UPDATE users
         SET domain_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING domain_id`,
        [domainId, user.id],
      );
      if (!updated.rows[0]) {
        return reply.status(404).send({ error: 'User profile not found.' });
      }
      await Promise.all(affected.rows.map((row) => invalidateRouteCache(row.workspace_id)));
      return { domain_id: updated.rows[0].domain_id };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `Domain ID "${domainId}" is already assigned to another user.` });
      }
      throw err;
    }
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
