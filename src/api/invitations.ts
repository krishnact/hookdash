import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  createDbSession,
  hashPassword,
  invalidateUserCountCache,
  loadAuthConfig,
  normalizeUsername,
  resolveRequestUser,
  setSessionCookie,
  sha256Hex,
  USERNAME_REGEX,
  validatePassword,
} from '../auth.js';
import { writeAuditLog } from '../audit.js';

const acceptInvitationSchema = z.object({
  username: z.string().trim().min(3).max(40).optional(),
  display_name: z.string().trim().max(80).optional(),
  password: z.string().min(8).max(128).optional(),
});

// Simple per-IP rate limit for public invitation endpoints (30 req / 15 min)
const INVITE_LIMIT = 30;
const INVITE_WINDOW_MS = 15 * 60 * 1000;
const inviteAttempts = new Map<string, { count: number; resetAt: number }>();

function checkInviteRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = inviteAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    inviteAttempts.set(ip, { count: 1, resetAt: now + INVITE_WINDOW_MS });
    return true;
  }
  if (entry.count >= INVITE_LIMIT) return false;
  entry.count++;
  return true;
}

export const invitationPublicRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/invitations/:token — non-sensitive invitation preview
  fastify.get('/:token', async (request, reply) => {
    if (!checkInviteRateLimit(request.ip || 'unknown')) {
      return reply.status(429).send({ error: 'Too many requests. Please try again later.' });
    }
    const { token } = request.params as { token: string };
    if (!token || token.length < 16) {
      return reply.status(404).send({ error: 'Invitation not found.' });
    }
    const tokenHash = sha256Hex(token);
    const res = await db.query<{
      id: string;
      organization_id: string;
      organization_name: string;
      organization_slug: string;
      email: string;
      role: string;
      status: string;
      expires_at: Date | string;
    }>(
      `SELECT i.id, i.organization_id, o.name AS organization_name, o.slug AS organization_slug,
              i.email, i.role, i.status, i.expires_at
       FROM organization_invitations i
       JOIN organizations o ON o.id = i.organization_id
       WHERE i.token_hash = $1
       LIMIT 1`,
      [tokenHash],
    );
    const row = res.rows[0];
    if (!row) {
      return reply.status(404).send({ error: 'Invitation not found.' });
    }
    const expiresMs = new Date(row.expires_at).getTime();
    const expired = row.status === 'pending' && expiresMs <= Date.now();
    const existingUser = await db.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [
      row.email.toLowerCase(),
    ]);
    const currentUser = await resolveRequestUser(request, db, loadAuthConfig());
    return {
      id: row.id,
      organization_name: row.organization_name,
      organization_slug: row.organization_slug,
      email: row.email,
      role: row.role,
      status: expired ? 'expired' : row.status,
      expires_at: new Date(expiresMs).toISOString(),
      requires_signup: !currentUser && (existingUser.rowCount ?? 0) === 0,
      signed_in_as: currentUser && !currentUser.is_env_admin && currentUser.id !== 'anon'
        ? currentUser.username
        : null,
    };
  });

  // POST /api/invitations/:token/accept — atomic acceptance for signed-in user or new signup
  fastify.post('/:token/accept', async (request, reply) => {
    if (!checkInviteRateLimit(request.ip || 'unknown')) {
      return reply.status(429).send({ error: 'Too many requests. Please try again later.' });
    }
    const { token } = request.params as { token: string };
    if (!token || token.length < 16) {
      return reply.status(404).send({ error: 'Invitation not found.' });
    }
    const parsed = acceptInvitationSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const tokenHash = sha256Hex(token);
    const currentUser = await resolveRequestUser(request, db, loadAuthConfig());
    const hasLocalSession = Boolean(currentUser && !currentUser.is_env_admin && currentUser.id !== 'anon');

    // Look up invite first so we can validate signup inputs before mutating state.
    const lookup = await db.query<{
      id: string;
      organization_id: string;
      email: string;
      role: string;
      status: string;
      expires_at: Date | string;
    }>(
      `SELECT id, organization_id, email, role, status, expires_at
       FROM organization_invitations
       WHERE token_hash = $1
       LIMIT 1`,
      [tokenHash],
    );
    const invite = lookup.rows[0];
    if (!invite) {
      return reply.status(404).send({ error: 'Invitation not found.' });
    }
    if (invite.status !== 'pending') {
      return reply.status(409).send({ error: `This invitation has already been ${invite.status}.` });
    }
    if (new Date(invite.expires_at).getTime() <= Date.now()) {
      await db.query(
        `UPDATE organization_invitations SET status = 'expired' WHERE id = $1 AND status = 'pending'`,
        [invite.id],
      );
      return reply.status(410).send({ error: 'This invitation has expired.' });
    }

    let userId: string;
    let createdNewUser = false;

    if (hasLocalSession && currentUser) {
      userId = currentUser.id;
    } else {
      const rawUsername = parsed.data.username ?? '';
      const username = normalizeUsername(rawUsername);
      if (!USERNAME_REGEX.test(username)) {
        return reply.status(400).send({
          error: 'Username is required (3-40 chars, lowercase letters, numbers, dot, hyphen, underscore).',
        });
      }
      const pwdErr = validatePassword(parsed.data.password);
      if (pwdErr) {
        return reply.status(400).send({ error: pwdErr });
      }
      const usernameTaken = await db.query('SELECT 1 FROM users WHERE username = $1 LIMIT 1', [username]);
      if ((usernameTaken.rowCount ?? 0) > 0) {
        return reply.status(409).send({ error: `Username "${username}" is already taken.` });
      }
      const emailTaken = await db.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [
        invite.email.toLowerCase(),
      ]);
      if ((emailTaken.rowCount ?? 0) > 0) {
        return reply.status(409).send({
          error: 'An account with this email already exists. Please sign in first to accept this invitation.',
        });
      }

      userId = `usr_${nanoid(12)}`;
      const passwordHash = await hashPassword(parsed.data.password!);
      await db.query(
        `INSERT INTO users (id, username, email, display_name, password_hash, role, active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, 1, 0)`,
        [
          userId,
          username,
          invite.email.toLowerCase(),
          parsed.data.display_name || username,
          passwordHash,
          invite.role === 'super_admin' || invite.role === 'admin' ? 'admin' : 'operator',
        ],
      );
      createdNewUser = true;
      invalidateUserCountCache();
    }

    // Atomically mark invitation accepted to prevent double-accept races.
    const claimed = await db.query<{ id: string }>(
      `UPDATE organization_invitations
       SET status = 'accepted',
           accepted_by_user_id = $1,
           accepted_at = NOW()
       WHERE id = $2 AND status = 'pending' AND expires_at > NOW()
       RETURNING id`,
      [userId, invite.id],
    );
    if ((claimed.rowCount ?? 0) === 0) {
      if (createdNewUser) {
        await db.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
        invalidateUserCountCache();
      }
      return reply.status(409).send({ error: 'This invitation is no longer valid.' });
    }

    await db.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()`,
      [invite.organization_id, userId, invite.role],
    );

    await writeAuditLog(db, {
      actorUserId: userId,
      targetOrganizationId: invite.organization_id,
      action: 'invitation.accept',
      resourceType: 'invitation',
      resourceId: invite.id,
      metadata: { email: invite.email, role: invite.role, created_user: createdNewUser },
      ip: request.ip || null,
    });

    if (createdNewUser) {
      const { token: sessionToken } = await createDbSession(db, userId, undefined, invite.organization_id);
      setSessionCookie(request, reply, sessionToken);
    }

    return {
      ok: true,
      organization_id: invite.organization_id,
      role: invite.role,
      created_user: createdNewUser,
    };
  });
};
