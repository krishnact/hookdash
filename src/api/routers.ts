import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  isArtifactLocked,
  LOCKED_HTTP_STATUS,
  parseUnlockRequest,
  serializeLockFields,
} from '../artifact-lock.js';
import { parseArtifactNotes } from '../artifact-meta.js';
import { validateTransformScript } from '../delivery/transform.js';
import { requireWorkspace } from '../workspaces.js';
import { invalidateRouteCache } from '../routing.js';
import { ensureDefaultRouter } from '../default-router.js';

const ROUTER_NAME_REGEX = /^[a-z0-9-]+$/;

const routerBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Router name is required')
    .max(120)
    .regex(ROUTER_NAME_REGEX, 'Router name must be lowercase alphanumeric with hyphens'),
  notes: z.string().max(4000).nullable().optional(),
  event_filter: z.array(z.string()).nullable().optional(),
  transform_script: z.string().max(10000).nullable().optional(),
  source_ids: z.array(z.string().min(1)).optional(),
  endpoint_ids: z.array(z.string().min(1)).optional(),
  active: z.boolean().optional(),
});

const routerUpdateSchema = routerBodySchema.partial();

function serializeRouter(row: any, sourceIds: string[] = [], endpointIds: string[] = []) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    notes: row.notes ?? null,
    event_filter: row.event_filter ? JSON.parse(row.event_filter) : null,
    transform_script: row.transform_script ?? null,
    is_default: Number(row.is_default) === 1,
    active: Number(row.active) === 1,
    source_ids: sourceIds,
    endpoint_ids: endpointIds,
    source_count: sourceIds.length,
    endpoint_count: endpointIds.length,
    ...serializeLockFields(row),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function loadMembership(db: any, routerId: string): Promise<{ sourceIds: string[]; endpointIds: string[] }> {
  const [sources, endpoints] = await Promise.all([
    db.query('SELECT source_id FROM router_sources WHERE router_id = $1 ORDER BY source_id', [routerId]),
    db.query('SELECT endpoint_id FROM router_endpoints WHERE router_id = $1 ORDER BY endpoint_id', [routerId]),
  ]);
  return {
    sourceIds: sources.rows.map((r: { source_id: string }) => r.source_id),
    endpointIds: endpoints.rows.map((r: { endpoint_id: string }) => r.endpoint_id),
  };
}

async function replaceMembership(
  db: any,
  workspaceId: string,
  routerId: string,
  sourceIds: string[] | undefined,
  endpointIds: string[] | undefined,
): Promise<string | null> {
  if (sourceIds) {
    const unique = [...new Set(sourceIds)];
    if (unique.length > 0) {
      const check = await db.query(
        'SELECT id FROM sources WHERE workspace_id = $1 AND id = ANY($2::text[])',
        [workspaceId, unique],
      );
      if ((check.rowCount ?? 0) !== unique.length) return 'One or more sources do not belong to this workspace.';
    }
    await db.query('DELETE FROM router_sources WHERE router_id = $1', [routerId]);
    for (const sourceId of unique) {
      await db.query('INSERT INTO router_sources (router_id, source_id) VALUES ($1, $2)', [routerId, sourceId]);
    }
  }
  if (endpointIds) {
    const unique = [...new Set(endpointIds)];
    if (unique.length > 0) {
      const check = await db.query(
        'SELECT id FROM endpoints WHERE workspace_id = $1 AND id = ANY($2::text[])',
        [workspaceId, unique],
      );
      if ((check.rowCount ?? 0) !== unique.length) return 'One or more endpoints do not belong to this workspace.';
    }
    await db.query('DELETE FROM router_endpoints WHERE router_id = $1', [routerId]);
    for (const endpointId of unique) {
      await db.query('INSERT INTO router_endpoints (router_id, endpoint_id) VALUES ($1, $2)', [routerId, endpointId]);
    }
  }
  return null;
}

export const routerRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    await ensureDefaultRouter(db, ws.id);
    const res = await db.query(
      `SELECT r.*,
              COALESCE(array_agg(DISTINCT rs.source_id) FILTER (WHERE rs.source_id IS NOT NULL), '{}') AS source_ids,
              COALESCE(array_agg(DISTINCT re.endpoint_id) FILTER (WHERE re.endpoint_id IS NOT NULL), '{}') AS endpoint_ids
       FROM routers r
       LEFT JOIN router_sources rs ON rs.router_id = r.id
       LEFT JOIN router_endpoints re ON re.router_id = r.id
       WHERE r.workspace_id = $1
       GROUP BY r.id
       ORDER BY r.is_default DESC, r.name ASC`,
      [ws.id],
    );
    return res.rows.map((row: any) =>
      serializeRouter(row, row.source_ids ?? [], row.endpoint_ids ?? []),
    );
  });

  fastify.get('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const res = await db.query('SELECT * FROM routers WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if (!res.rows[0]) return reply.status(404).send({ error: 'Router not found' });
    const membership = await loadMembership(db, id);
    return serializeRouter(res.rows[0], membership.sourceIds, membership.endpointIds);
  });

  fastify.post('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = routerBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const notes = parseArtifactNotes(parsed.data.notes);
    if (!notes.ok) return reply.status(400).send({ error: notes.error });
    const transform =
      typeof parsed.data.transform_script === 'string' && parsed.data.transform_script.trim()
        ? parsed.data.transform_script
        : null;
    if (transform) {
      const syntaxError = validateTransformScript(transform);
      if (syntaxError) return reply.status(400).send({ error: syntaxError });
    }

    const id = `rtr_${nanoid(12)}`;
    try {
      await db.query(
        `INSERT INTO routers (id, workspace_id, name, notes, event_filter, transform_script, is_default, active)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`,
        [
          id,
          ws.id,
          parsed.data.name,
          notes.value,
          parsed.data.event_filter ? JSON.stringify(parsed.data.event_filter) : null,
          transform,
          parsed.data.active === false ? 0 : 1,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `A router named "${parsed.data.name}" already exists.` });
      }
      throw err;
    }

    const membershipError = await replaceMembership(
      db,
      ws.id,
      id,
      parsed.data.source_ids ?? [],
      parsed.data.endpoint_ids ?? [],
    );
    if (membershipError) {
      await db.query('DELETE FROM routers WHERE id = $1', [id]);
      return reply.status(400).send({ error: membershipError });
    }
    await invalidateRouteCache(ws.id);
    const created = await db.query('SELECT * FROM routers WHERE id = $1', [id]);
    const membership = await loadMembership(db, id);
    return reply.status(201).send(serializeRouter(created.rows[0], membership.sourceIds, membership.endpointIds));
  });

  fastify.put('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existingRes = await db.query('SELECT * FROM routers WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    const existing = existingRes.rows[0];
    if (!existing) return reply.status(404).send({ error: 'Router not found' });
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Router "${existing.name}" is locked. An admin must temporarily unlock it before editing.`,
      });
    }

    const parsed = routerUpdateSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    let nextNotes = existing.notes ?? null;
    if (parsed.data.notes !== undefined) {
      const notes = parseArtifactNotes(parsed.data.notes);
      if (!notes.ok) return reply.status(400).send({ error: notes.error });
      nextNotes = notes.value;
    }
    let nextTransform = existing.transform_script ?? null;
    if (parsed.data.transform_script !== undefined) {
      nextTransform =
        typeof parsed.data.transform_script === 'string' && parsed.data.transform_script.trim()
          ? parsed.data.transform_script
          : null;
      if (nextTransform) {
        const syntaxError = validateTransformScript(nextTransform);
        if (syntaxError) return reply.status(400).send({ error: syntaxError });
      }
    }

    try {
      await db.query(
        `UPDATE routers
         SET name = $1, notes = $2, event_filter = $3, transform_script = $4, active = $5
         WHERE id = $6 AND workspace_id = $7`,
        [
          parsed.data.name ?? existing.name,
          nextNotes,
          parsed.data.event_filter !== undefined
            ? (parsed.data.event_filter ? JSON.stringify(parsed.data.event_filter) : null)
            : existing.event_filter,
          nextTransform,
          parsed.data.active !== undefined ? (parsed.data.active ? 1 : 0) : existing.active,
          id,
          ws.id,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `A router named "${parsed.data.name}" already exists.` });
      }
      throw err;
    }

    const membershipError = await replaceMembership(
      db,
      ws.id,
      id,
      parsed.data.source_ids,
      parsed.data.endpoint_ids,
    );
    if (membershipError) return reply.status(400).send({ error: membershipError });
    await invalidateRouteCache(ws.id);
    const updated = await db.query('SELECT * FROM routers WHERE id = $1', [id]);
    const membership = await loadMembership(db, id);
    return serializeRouter(updated.rows[0], membership.sourceIds, membership.endpointIds);
  });

  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existingRes = await db.query('SELECT * FROM routers WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    const existing = existingRes.rows[0];
    if (!existing) return reply.status(404).send({ error: 'Router not found' });
    if (Number(existing.is_default) === 1) {
      return reply.status(409).send({ error: 'The default router cannot be deleted. Disable it or edit its membership instead.' });
    }
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Router "${existing.name}" is locked. An admin must temporarily unlock it before deleting.`,
      });
    }
    await db.query('DELETE FROM routers WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    await invalidateRouteCache(ws.id);
    return { success: true };
  });

  fastify.post('/:id/lock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    if (request.authUser && request.authUser.role !== 'admin') {
      return reply.status(403).send({ error: 'Admin role required to lock routers.' });
    }
    const { id } = request.params as { id: string };
    const actor = request.authUser?.username ?? 'admin';
    const res = await db.query(
      `UPDATE routers SET locked = 1, unlocked_until = NULL, locked_by = $1, locked_at = NOW()
       WHERE id = $2 AND workspace_id = $3 RETURNING *`,
      [actor, id, ws.id],
    );
    if (!res.rows[0]) return reply.status(404).send({ error: 'Router not found' });
    const membership = await loadMembership(db, id);
    return serializeRouter(res.rows[0], membership.sourceIds, membership.endpointIds);
  });

  fastify.post('/:id/unlock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    if (request.authUser && request.authUser.role !== 'admin') {
      return reply.status(403).send({ error: 'Admin role required to unlock routers.' });
    }
    const parsed = parseUnlockRequest(request.body);
    if (!parsed.ok) return reply.status(400).send({ error: parsed.error });
    const { id } = request.params as { id: string };
    const res = parsed.permanent
      ? await db.query(
          `UPDATE routers SET locked = 0, unlocked_until = NULL, locked_by = NULL, locked_at = NULL
           WHERE id = $1 AND workspace_id = $2 RETURNING *`,
          [id, ws.id],
        )
      : await db.query(
          `UPDATE routers SET unlocked_until = $1 WHERE id = $2 AND workspace_id = $3 RETURNING *`,
          [parsed.unlockedUntil, id, ws.id],
        );
    if (!res.rows[0]) return reply.status(404).send({ error: 'Router not found' });
    const membership = await loadMembership(db, id);
    return serializeRouter(res.rows[0], membership.sourceIds, membership.endpointIds);
  });

  fastify.post('/transform/preview', async (request, reply) => {
    const body = (request.body ?? {}) as any;
    if (!body.script || typeof body.script !== 'string' || !body.script.trim()) {
      return reply.status(400).send({ error: 'script is required' });
    }
    const validationError = validateTransformScript(body.script);
    if (validationError) return reply.status(400).send({ error: validationError });
    return { success: true };
  });
};
