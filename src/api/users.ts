import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { invalidateRouteCache } from '../routing.js';
import {
  hashPassword,
  invalidateUserCountCache,
  normalizeUsername,
  revokeAllUserSessions,
  USERNAME_REGEX,
  validatePassword,
} from '../auth.js';

const createUserSchema = z.object({
  username: z.string().min(3).max(40),
  display_name: z.string().trim().max(80).optional().nullable(),
  password: z.string().min(8).max(128),
  role: z.enum(['operator', 'admin']).default('operator'),
  must_change_password: z.boolean().optional(),
  workspace_ids: z.array(z.string().min(1)).optional(),
});

const updateUserSchema = z.object({
  display_name: z.string().trim().max(80).optional().nullable(),
  role: z.enum(['operator', 'admin']).optional(),
  active: z.boolean().optional(),
  must_change_password: z.boolean().optional(),
  workspace_ids: z.array(z.string().min(1)).optional(),
});

const resetPasswordSchema = z.object({
  new_password: z.string().min(8).max(128),
  must_change_password: z.boolean().optional(),
});

function serializeUser(row: any, workspaceIds: string[] = []) {
  return {
    id: row.id,
    username: row.username,
    domain_id: row.domain_id ?? null,
    display_name: row.display_name ?? null,
    role: row.role === 'admin' ? 'admin' : 'operator',
    active: Number(row.active) === 1,
    must_change_password: Number(row.must_change_password) === 1,
    workspace_ids: workspaceIds,
    last_login_at: row.last_login_at instanceof Date ? row.last_login_at.toISOString() : row.last_login_at ?? null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

async function replaceUserWorkspaces(db: any, userId: string, workspaceIds: string[]): Promise<string[]> {
  await db.query('DELETE FROM user_workspaces WHERE user_id = $1', [userId]);
  if (workspaceIds.length === 0) return [];
  const valid = await db.query(
    'SELECT id FROM workspaces WHERE id = ANY($1::text[]) OR slug = ANY($1::text[])',
    [workspaceIds],
  );
  const resolvedIds = valid.rows.map((r: any) => String(r.id));
  for (const wsId of resolvedIds) {
    await db.query(
      'INSERT INTO user_workspaces (user_id, workspace_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, wsId],
    );
  }
  return resolvedIds;
}

/**
 * Local database user management routes.
 * Strictly restricted to the env-defined super-admin by the auth hook in src/auth.ts.
 */
export const userRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // Double-check site_admin super_admin requirement directly inside plugin
  fastify.addHook('onRequest', async (request, reply) => {
    if (!request.authUser?.is_env_admin && !(request.authUser?.is_site_admin_org && request.authUser?.org_role === 'super_admin')) {
      return reply.status(403).send({ error: 'Only a Site Admin Super Admin can manage global users.' });
    }
  });

  // GET /api/users
  fastify.get('/', async () => {
    const res = await db.query(
      `SELECT id, username, domain_id, display_name, role, active, must_change_password, last_login_at, created_at, updated_at
       FROM users
       ORDER BY created_at DESC`,
    );
    const assignRes = await db.query<{ user_id: string; workspace_id: string }>(
      'SELECT user_id, workspace_id FROM user_workspaces',
    );
    const byUser = new Map<string, string[]>();
    for (const r of assignRes.rows) {
      const list = byUser.get(r.user_id) ?? [];
      list.push(r.workspace_id);
      byUser.set(r.user_id, list);
    }
    return { users: res.rows.map((u) => serializeUser(u, byUser.get(u.id) ?? [])) };
  });

  // POST /api/users
  fastify.post('/', async (request, reply) => {
    const parsed = createUserSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const username = normalizeUsername(parsed.data.username);
    if (!USERNAME_REGEX.test(username)) {
      return reply.status(400).send({
        error: 'Username must be 3-40 chars (lowercase letters, numbers, dot, hyphen, underscore; starting with letter/number).',
      });
    }

    const envUsername = (process.env.HOOKRELAY_USERNAME ?? '').trim().toLowerCase();
    if (envUsername && username === envUsername) {
      return reply.status(409).send({
        error: 'Username conflicts with the env-defined admin HOOKRELAY_USERNAME.',
      });
    }

    const pwdErr = validatePassword(parsed.data.password);
    if (pwdErr) {
      return reply.status(400).send({ error: pwdErr });
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const id = `usr_${nanoid(12)}`;

    try {
      const res = await db.query(
        `INSERT INTO users (id, username, domain_id, display_name, password_hash, role, active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
         RETURNING id, username, domain_id, display_name, role, active, must_change_password, last_login_at, created_at, updated_at`,
        [
          id,
          username,
          `dom_${nanoid(16).toLowerCase()}`,
          parsed.data.display_name || null,
          passwordHash,
          parsed.data.role,
          parsed.data.must_change_password ? 1 : 0,
        ],
      );
      invalidateUserCountCache();
      const wsIds = parsed.data.workspace_ids
        ? await replaceUserWorkspaces(db, id, parsed.data.workspace_ids)
        : [];
      return reply.status(201).send({ user: serializeUser(res.rows[0], wsIds) });
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({ error: `Username "${username}" already exists.` });
      }
      throw err;
    }
  });

  // PUT /api/users/:id
  fastify.put('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateUserSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const existing = await db.query('SELECT * FROM users WHERE id = $1', [id]);
    const current = existing.rows[0];
    if (!current) {
      return reply.status(404).send({ error: 'User not found.' });
    }

    const displayName =
      parsed.data.display_name !== undefined ? parsed.data.display_name || null : current.display_name;
    const role = parsed.data.role ?? current.role;
    const active = parsed.data.active !== undefined ? (parsed.data.active ? 1 : 0) : current.active;
    const mustChange =
      parsed.data.must_change_password !== undefined
        ? parsed.data.must_change_password
          ? 1
          : 0
        : current.must_change_password;

    const res = await db.query(
      `UPDATE users
       SET display_name = $1, role = $2, active = $3, must_change_password = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING id, username, domain_id, display_name, role, active, must_change_password, last_login_at, created_at, updated_at`,
      [displayName, role, active, mustChange, id],
    );

    if (active === 0) {
      await revokeAllUserSessions(db, id);
    }

    let wsIds: string[];
    if (parsed.data.workspace_ids !== undefined) {
      wsIds = await replaceUserWorkspaces(db, id, parsed.data.workspace_ids);
    } else {
      const wsRes = await db.query<{ workspace_id: string }>(
        'SELECT workspace_id FROM user_workspaces WHERE user_id = $1',
        [id],
      );
      wsIds = wsRes.rows.map((r) => r.workspace_id);
    }

    return { user: serializeUser(res.rows[0], wsIds) };
  });

  // POST /api/users/:id/reset-password
  fastify.post('/:id/reset-password', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = resetPasswordSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const pwdErr = validatePassword(parsed.data.new_password);
    if (pwdErr) {
      return reply.status(400).send({ error: pwdErr });
    }

    const nextHash = await hashPassword(parsed.data.new_password);
    const mustChange = parsed.data.must_change_password === true ? 1 : 0;

    const res = await db.query(
      `UPDATE users
       SET password_hash = $1, must_change_password = $2, active = 1, updated_at = NOW()
       WHERE id = $3
       RETURNING id`,
      [nextHash, mustChange, id],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'User not found.' });
    }

    await revokeAllUserSessions(db, id);
    return { ok: true };
  });

  // DELETE /api/users/:id
  fastify.delete('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const affected = await db.query<{ workspace_id: string }>(
      `SELECT DISTINCT workspace_id
       FROM endpoints
       WHERE domain_id = (SELECT domain_id FROM users WHERE id = $1)`,
      [id],
    );
    const res = await db.query('DELETE FROM users WHERE id = $1 RETURNING id', [id]);
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'User not found.' });
    }
    await db.query('DELETE FROM user_saved_filters WHERE owner_key = $1', [`user:${id}`]);
    await Promise.all(affected.rows.map((row) => invalidateRouteCache(row.workspace_id)));
    invalidateUserCountCache();
    return { ok: true };
  });
};
