import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  DEFAULT_WORKSPACE_ID,
  hasWorkspaceAccess,
  invalidateWorkspaceCache,
  serializeWorkspace,
  WORKSPACE_SLUG_REGEX,
} from '../workspaces.js';
import { ensureDefaultRouter } from '../default-router.js';

const createWorkspaceSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, 'Workspace slug is required')
    .max(48, 'Workspace slug must be at most 48 characters')
    .regex(
      WORKSPACE_SLUG_REGEX,
      'Workspace slug must be lowercase letters, numbers, and hyphens (starting with a letter or number)',
    ),
  name: z.string().trim().min(1, 'Workspace name is required').max(80),
  description: z.string().trim().max(240).nullable().optional(),
});

const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(1, 'Workspace name cannot be empty').max(80).optional(),
  description: z.string().trim().max(240).nullable().optional(),
});

interface WorkspaceCountRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: number;
  created_at: Date | string;
  updated_at: Date | string;
  source_count: string | number;
  endpoint_count: string | number;
  event_count: string | number;
  auth_token_count: string | number;
  cron_job_count: string | number;
}

const WORKSPACE_SELECT_SQL = `
  SELECT
    w.id,
    w.slug,
    w.name,
    w.description,
    w.is_default,
    w.created_at,
    w.updated_at,
    (SELECT COUNT(*)::text FROM sources s WHERE s.workspace_id = w.id) AS source_count,
    (SELECT COUNT(*)::text FROM endpoints ep WHERE ep.workspace_id = w.id) AS endpoint_count,
    (SELECT COUNT(*)::text FROM events ev WHERE ev.workspace_id = w.id) AS event_count,
    (SELECT COUNT(*)::text FROM auth_tokens t WHERE t.workspace_id = w.id) AS auth_token_count,
    (SELECT COUNT(*)::text FROM cron_jobs cj WHERE cj.workspace_id = w.id) AS cron_job_count
  FROM workspaces w
`;

function serializeWithCounts(row: WorkspaceCountRow) {
  return {
    ...serializeWorkspace(row),
    source_count: Number(row.source_count ?? 0),
    endpoint_count: Number(row.endpoint_count ?? 0),
    event_count: Number(row.event_count ?? 0),
    auth_token_count: Number(row.auth_token_count ?? 0),
    cron_job_count: Number(row.cron_job_count ?? 0),
  };
}

export const workspaceRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/workspaces — lists workspaces accessible to the current user
  fastify.get('/', async (request) => {
    const res = await db.query<WorkspaceCountRow>(
      `${WORKSPACE_SELECT_SQL} ORDER BY w.is_default DESC, w.name ASC`,
    );
    const accessible = res.rows.filter((r) => hasWorkspaceAccess(request.authUser, r.id));
    return accessible.map(serializeWithCounts);
  });

  // POST /api/workspaces — create a new workspace (admin / env-admin)
  fastify.post('/', async (request, reply) => {
    const parsed = createWorkspaceSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const { slug, name, description } = parsed.data;
    const id = `ws_${nanoid(10)}`;

    try {
      await db.query(
        `INSERT INTO workspaces (id, slug, name, description, is_default)
         VALUES ($1, $2, $3, $4, 0)`,
        [id, slug, name, description ?? null],
      );
      await ensureDefaultRouter(db, id);
      invalidateWorkspaceCache();
      const res = await db.query<WorkspaceCountRow>(`${WORKSPACE_SELECT_SQL} WHERE w.id = $1`, [id]);
      return reply.status(201).send(serializeWithCounts(res.rows[0]));
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') {
        return reply.status(409).send({ error: `Workspace slug "${slug}" already exists.` });
      }
      throw err;
    }
  });

  // PUT /api/workspaces/:id — update name/description (slug is immutable to protect webhook URLs)
  fastify.put<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const parsed = updateWorkspaceSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const { id } = request.params;
    const existing = await db.query<{ id: string }>('SELECT id FROM workspaces WHERE id = $1 OR slug = $1', [id]);
    const ws = existing.rows[0];
    if (!ws) {
      return reply.status(404).send({ error: 'Workspace not found.' });
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (parsed.data.name !== undefined) {
      sets.push(`name = $${idx++}`);
      params.push(parsed.data.name);
    }
    if (parsed.data.description !== undefined) {
      sets.push(`description = $${idx++}`);
      params.push(parsed.data.description);
    }
    if (sets.length === 0) {
      const current = await db.query<WorkspaceCountRow>(`${WORKSPACE_SELECT_SQL} WHERE w.id = $1`, [ws.id]);
      return serializeWithCounts(current.rows[0]);
    }

    sets.push('updated_at = NOW()');
    params.push(ws.id);
    await db.query(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = $${idx}`, params);
    invalidateWorkspaceCache();

    const updated = await db.query<WorkspaceCountRow>(`${WORKSPACE_SELECT_SQL} WHERE w.id = $1`, [ws.id]);
    return serializeWithCounts(updated.rows[0]);
  });

  // DELETE /api/workspaces/:id — delete non-default workspace and cascade its scoped data
  fastify.delete<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const { id } = request.params;
    const existing = await db.query<{ id: string; slug: string; is_default: number }>(
      'SELECT id, slug, is_default FROM workspaces WHERE id = $1 OR slug = $1',
      [id],
    );
    const ws = existing.rows[0];
    if (!ws) {
      return reply.status(404).send({ error: 'Workspace not found.' });
    }
    if (Number(ws.is_default) === 1 || ws.id === DEFAULT_WORKSPACE_ID) {
      return reply.status(400).send({ error: 'The default workspace cannot be deleted.' });
    }

    await db.query('DELETE FROM workspaces WHERE id = $1', [ws.id]);
    invalidateWorkspaceCache();
    return { deleted: true, id: ws.id, slug: ws.slug };
  });
};
