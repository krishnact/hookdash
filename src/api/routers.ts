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
import { applyTransform, invalidateTransformScript, validateTransformScript } from '../delivery/transform.js';
import { buildDeliveryContext } from '../delivery/templates.js';
import { requireWorkspace } from '../workspaces.js';
import { invalidateRouteCache } from '../routing.js';
import { ensureDefaultRouter } from '../default-router.js';
import { parseTransformFailurePolicy, reprocessTransformFailed } from '../delivery/transform-failure.js';
import { deliveryEvents } from '../delivery/worker.js';
import { getDeliverySettings } from '../delivery/settings.js';
import { importPortableSources, serializePortableSource } from './sources.js';
import { importPortableEndpoints, serializePortableEndpoint } from './endpoints.js';
import { toIsoTimestamp } from '../timestamps.js';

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
  transform_failure_policy: z.enum(['passthrough', 'park']).optional(),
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
    transform_failure_policy: parseTransformFailurePolicy(row.transform_failure_policy),
    is_default: Number(row.is_default) === 1,
    active: Number(row.active) === 1,
    source_ids: sourceIds,
    endpoint_ids: endpointIds,
    source_count: sourceIds.length,
    endpoint_count: endpointIds.length,
    ...serializeLockFields(row),
    created_at: toIsoTimestamp(row.created_at) ?? String(row.created_at),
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

async function findRouterImportCollisions(
  db: any,
  workspaceId: string,
  sources: unknown[],
  endpoints: unknown[],
): Promise<string[]> {
  const collisions: string[] = [];
  const sourceNames: string[] = [];
  const seenSources = new Set<string>();
  for (const item of sources) {
    const name = typeof (item as any)?.name === 'string' ? (item as any).name.trim() : '';
    if (!name) continue;
    if (seenSources.has(name)) {
      collisions.push(`source path "${name}" is duplicated in the import file`);
      continue;
    }
    seenSources.add(name);
    sourceNames.push(name);
  }

  const endpointUrls: string[] = [];
  const seenEndpoints = new Set<string>();
  for (const item of endpoints) {
    const url = typeof (item as any)?.url === 'string' ? (item as any).url.trim() : '';
    if (!url) continue;
    if (seenEndpoints.has(url)) {
      collisions.push(`endpoint destination "${url}" is duplicated in the import file`);
      continue;
    }
    seenEndpoints.add(url);
    endpointUrls.push(url);
  }

  if (sourceNames.length > 0) {
    const existingSources = await db.query(
      'SELECT name FROM sources WHERE workspace_id = $1 AND name = ANY($2::text[]) ORDER BY name ASC',
      [workspaceId, sourceNames],
    );
    for (const row of existingSources.rows as Array<{ name: string }>) {
      collisions.push(`source path "${row.name}" already exists`);
    }
  }

  if (endpointUrls.length > 0) {
    const existingEndpoints = await db.query(
      'SELECT url FROM endpoints WHERE workspace_id = $1 AND url = ANY($2::text[]) ORDER BY url ASC',
      [workspaceId, endpointUrls],
    );
    for (const row of existingEndpoints.rows as Array<{ url: string }>) {
      collisions.push(`endpoint destination "${row.url}" already exists`);
    }
  }

  return collisions;
}

async function replaceMembership(
  db: any,
  organizationId: string,
  routerId: string,
  sourceIds: string[] | undefined,
  endpointIds: string[] | undefined,
): Promise<string | null> {
  if (sourceIds) {
    const unique = [...new Set(sourceIds)];
    if (unique.length > 0) {
      const check = await db.query(
        'SELECT id FROM sources WHERE organization_id = $1 AND id = ANY($2::text[])',
        [organizationId, unique],
      );
      if ((check.rowCount ?? 0) !== unique.length) return 'One or more sources do not belong to this organization.';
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
        'SELECT id FROM endpoints WHERE organization_id = $1 AND id = ANY($2::text[])',
        [organizationId, unique],
      );
      if ((check.rowCount ?? 0) !== unique.length) return 'One or more endpoints do not belong to this organization.';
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

  async function buildRouterExport(workspaceId: string, routerId?: string) {
    const params: unknown[] = [workspaceId];
    const routerFilter = routerId ? ' AND r.id = $2' : '';
    if (routerId) params.push(routerId);

    const res = await db.query(
      `SELECT r.id, r.name, r.notes, r.event_filter, r.transform_script, r.transform_failure_policy, r.is_default, r.active,
              COALESCE(
                JSON_AGG(DISTINCT s.name) FILTER (WHERE s.name IS NOT NULL),
                '[]'::json
              ) AS source_names,
              COALESCE(
                JSON_AGG(DISTINCT e.url) FILTER (WHERE e.url IS NOT NULL),
                '[]'::json
              ) AS endpoint_urls
       FROM routers r
       LEFT JOIN router_sources rs ON rs.router_id = r.id
       LEFT JOIN sources s ON s.id = rs.source_id
       LEFT JOIN router_endpoints re ON re.router_id = r.id
       LEFT JOIN endpoints e ON e.id = re.endpoint_id
       WHERE r.workspace_id = $1${routerFilter}
       GROUP BY r.id
       ORDER BY r.is_default DESC, r.name ASC`,
      params,
    );
    const routers = res.rows.map((r: any) => ({
      name: r.name,
      notes: r.notes ?? null,
      event_filter: r.event_filter ? JSON.parse(r.event_filter) : null,
      transform_script: r.transform_script ?? null,
      transform_failure_policy: parseTransformFailurePolicy(r.transform_failure_policy),
      is_default: Number(r.is_default) === 1,
      active: Number(r.active) === 1,
      source_names: Array.isArray(r.source_names) ? r.source_names : [],
      endpoint_urls: Array.isArray(r.endpoint_urls) ? r.endpoint_urls : [],
    }));

    const sourceRes = await db.query(
      `SELECT DISTINCT s.name, s.notes, s.provider, s.signing_secret, s.rate_limit_count, s.rate_limit_window_sec, s.allow_get, s.active
       FROM sources s
       JOIN router_sources rs ON rs.source_id = s.id
       JOIN routers r ON r.id = rs.router_id
       WHERE r.workspace_id = $1${routerFilter}
       ORDER BY s.name ASC`,
      params,
    );
    const endpointRes = await db.query(
      `SELECT DISTINCT e.*
       FROM endpoints e
       JOIN router_endpoints re ON re.endpoint_id = e.id
       JOIN routers r ON r.id = re.router_id
       WHERE r.workspace_id = $1${routerFilter}
       ORDER BY e.url ASC`,
      params,
    );

    return {
      routers,
      sources: sourceRes.rows.map((row: any) => serializePortableSource(row, false)),
      endpoints: endpointRes.rows.map((row: any) => serializePortableEndpoint(row)),
    };
  }

  // GET /api/routers/export — download portable routers JSON with connected sources and endpoints
  fastify.get('/export', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    await ensureDefaultRouter(db, ws.id);
    const payload = await buildRouterExport(ws.id);
    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="hookrelay-routers-${ws.slug}-${dateTag}.json"`)
      .send({
        format: 'hookrelay-routers',
        version: 1,
        workspace: ws.slug,
        exported_at: new Date().toISOString(),
        sources: payload.sources,
        endpoints: payload.endpoints,
        routers: payload.routers,
      });
  });

  // POST /api/routers/import — idempotent upsert by (workspace_id, name)
  fastify.post('/import', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const raw = request.body as any;
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.routers)
        ? raw.routers
        : [];
    if (list.length === 0) {
      return reply.status(400).send({ error: 'No routers found in import payload. Expected { routers: [...] }.' });
    }

    const defaultRouterId = await ensureDefaultRouter(db, ws.id);
    const sourceList = Array.isArray(raw?.sources) ? raw.sources : [];
    const endpointList = Array.isArray(raw?.endpoints) ? raw.endpoints : [];
    const collisions = await findRouterImportCollisions(db, ws.id, sourceList, endpointList);
    if (collisions.length > 0) {
      return reply.status(409).send({
        error: `Import failed because source paths or endpoint destinations collide: ${collisions.join('; ')}`,
        collisions,
      });
    }
    const sourcesImported =
      sourceList.length > 0
        ? await importPortableSources(db, ws.id, sourceList)
        : { created: 0, updated: 0, skipped: 0, errors: [] as string[] };
    const endpointsImported =
      endpointList.length > 0
        ? await importPortableEndpoints(
            db,
            ws.id,
            endpointList,
            await getDeliverySettings(db, fastify.hookrelayConfig?.delivery),
          )
        : { created: 0, updated: 0, skipped: 0, errors: [] as string[] };

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [...sourcesImported.errors, ...endpointsImported.errors];

    for (let i = 0; i < list.length; i++) {
      const item = list[i] as any;
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!ROUTER_NAME_REGEX.test(name) || name.length > 120) {
        skipped++;
        errors.push(`Item #${i + 1}: router name must be lowercase alphanumeric with hyphens.`);
        continue;
      }
      const notes = parseArtifactNotes(item.notes);
      if (!notes.ok) {
        skipped++;
        errors.push(`Item #${i + 1}: ${notes.error}`);
        continue;
      }
      const transform =
        typeof item.transform_script === 'string' && item.transform_script.trim()
          ? item.transform_script
          : null;
      if (transform) {
        const syntaxError = validateTransformScript(transform);
        if (syntaxError) {
          skipped++;
          errors.push(`Item #${i + 1}: ${syntaxError}`);
          continue;
        }
      }
      const failurePolicy = parseTransformFailurePolicy(item.transform_failure_policy);

      const isDefault = Boolean(item.is_default) || name === 'default';
      const existing = isDefault
        ? await db.query<{ id: string; locked: number; unlocked_until: Date | string | null; transform_script: string | null }>(
            'SELECT id, locked, unlocked_until, transform_script FROM routers WHERE id = $1 AND workspace_id = $2',
            [defaultRouterId, ws.id],
          )
        : await db.query<{ id: string; locked: number; unlocked_until: Date | string | null; transform_script: string | null }>(
            'SELECT id, locked, unlocked_until, transform_script FROM routers WHERE workspace_id = $1 AND name = $2',
            [ws.id, name],
          );

      if (existing.rows[0] && isArtifactLocked(existing.rows[0])) {
        skipped++;
        errors.push(`Item #${i + 1}: router "${name}" is locked; temporarily unlock it first.`);
        continue;
      }

      const sourceNames: string[] = Array.isArray(item.source_names) ? item.source_names : [];
      const endpointUrls: string[] = Array.isArray(item.endpoint_urls) ? item.endpoint_urls : [];

      const sourceIds: string[] = [];
      let membershipError: string | null = null;
      for (const sourceName of sourceNames) {
        const sourceRes = await db.query<{ id: string }>(
          'SELECT id FROM sources WHERE workspace_id = $1 AND name = $2',
          [ws.id, sourceName],
        );
        if (!sourceRes.rows[0]) {
          membershipError = `missing source "${sourceName}"`;
          break;
        }
        sourceIds.push(sourceRes.rows[0].id);
      }
      const endpointIds: string[] = [];
      if (!membershipError) {
        for (const endpointUrl of endpointUrls) {
          const endpointRes = await db.query<{ id: string }>(
            'SELECT id FROM endpoints WHERE workspace_id = $1 AND url = $2',
            [ws.id, endpointUrl],
          );
          if (!endpointRes.rows[0]) {
            membershipError = `missing endpoint "${endpointUrl}"`;
            break;
          }
          endpointIds.push(endpointRes.rows[0].id);
        }
      }
      if (membershipError) {
        skipped++;
        errors.push(`Item #${i + 1}: ${membershipError}`);
        continue;
      }

      let routerId = existing.rows[0]?.id ?? null;
      if (routerId) {
        await db.query(
          `UPDATE routers
           SET name = $1, notes = $2, event_filter = $3, transform_script = $4, transform_failure_policy = $5, active = $6
           WHERE id = $7 AND workspace_id = $8`,
          [
            isDefault ? 'default' : name,
            notes.value,
            item.event_filter ? JSON.stringify(item.event_filter) : null,
            transform,
            failurePolicy,
            item.active === false ? 0 : 1,
            routerId,
            ws.id,
          ],
        );
        invalidateTransformScript(existing.rows[0]?.transform_script);
        invalidateTransformScript(transform);
        updated++;
      } else {
        routerId = `rtr_${nanoid(12)}`;
        await db.query(
          `INSERT INTO routers (id, organization_id, workspace_id, name, notes, event_filter, transform_script, transform_failure_policy, is_default, active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9)`,
          [
            routerId,
            ws.organization_id,
            ws.id,
            name,
            notes.value,
            item.event_filter ? JSON.stringify(item.event_filter) : null,
            transform,
            failurePolicy,
            item.active === false ? 0 : 1,
          ],
        );
        invalidateTransformScript(transform);
        created++;
      }

      const replaceError = await replaceMembership(db, ws.organization_id, routerId, sourceIds, endpointIds);
      if (replaceError) {
        skipped++;
        errors.push(`Item #${i + 1}: ${replaceError}`);
      }
    }

    await invalidateRouteCache(ws.id);
    return {
      success: true,
      created,
      updated,
      skipped,
      errors,
      sources: sourcesImported,
      endpoints: endpointsImported,
    };
  });

  // GET /api/routers/:id/export — download one router with its connected sources and endpoints
  fastify.get('/:id/export', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existing = await db.query<{ id: string; name: string }>(
      'SELECT id, name FROM routers WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: 'Router not found' });
    const payload = await buildRouterExport(ws.id, id);
    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="hookrelay-router-${existing.rows[0].name}-${dateTag}.json"`,
      )
      .send({
        format: 'hookrelay-routers',
        version: 1,
        workspace: ws.slug,
        exported_at: new Date().toISOString(),
        sources: payload.sources,
        endpoints: payload.endpoints,
        routers: payload.routers,
      });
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
        `INSERT INTO routers (id, organization_id, workspace_id, name, notes, event_filter, transform_script, transform_failure_policy, is_default, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9)`,
        [
          id,
          ws.organization_id,
          ws.id,
          parsed.data.name,
          notes.value,
          parsed.data.event_filter ? JSON.stringify(parsed.data.event_filter) : null,
          transform,
          parseTransformFailurePolicy(parsed.data.transform_failure_policy),
          parsed.data.active === false ? 0 : 1,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `A router named "${parsed.data.name}" already exists.` });
      }
      throw err;
    }
    invalidateTransformScript(transform);

    const membershipError = await replaceMembership(
      db,
      ws.organization_id,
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
    const nextFailurePolicy =
      parsed.data.transform_failure_policy !== undefined
        ? parseTransformFailurePolicy(parsed.data.transform_failure_policy)
        : parseTransformFailurePolicy(existing.transform_failure_policy);

    try {
      await db.query(
        `UPDATE routers
         SET name = $1, notes = $2, event_filter = $3, transform_script = $4, transform_failure_policy = $5, active = $6
         WHERE id = $7 AND workspace_id = $8`,
        [
          parsed.data.name ?? existing.name,
          nextNotes,
          parsed.data.event_filter !== undefined
            ? (parsed.data.event_filter ? JSON.stringify(parsed.data.event_filter) : null)
            : existing.event_filter,
          nextTransform,
          nextFailurePolicy,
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
    invalidateTransformScript(existing.transform_script);
    invalidateTransformScript(nextTransform);

    const membershipError = await replaceMembership(
      db,
      ws.organization_id,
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
    invalidateTransformScript(existing.transform_script);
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

  fastify.post('/:id/reprocess-transform-failed', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existing = await db.query('SELECT id FROM routers WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if (!existing.rows[0]) return reply.status(404).send({ error: 'Router not found' });
    const result = await reprocessTransformFailed(db, { workspaceId: ws.id, routerId: id });
    if (result.requeued > 0) {
      await db.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [id]);
      deliveryEvents.emit('queue:wake');
      await fastify.forceWakeWorker?.().catch(() => {});
    }
    return { success: true, ...result };
  });

  fastify.post('/transform/preview', async (request, reply) => {
    const body = (request.body ?? {}) as {
      script?: string;
      payload?: unknown;
      headers?: Record<string, string>;
      query?: string;
      event_type?: string | null;
      source_name?: string;
      router?: { id?: string | null; name?: string; endpoints?: Array<{ id: string; name: string | null; url: string }> };
    };
    if (!body.script || typeof body.script !== 'string' || !body.script.trim()) {
      return reply.status(400).send({ error: 'script is required' });
    }
    const validationError = validateTransformScript(body.script);
    if (validationError) return reply.status(400).send({ error: validationError });

    const rawBody =
      typeof body.payload === 'string'
        ? body.payload
        : JSON.stringify(body.payload ?? { event: 'test.event', data: { amount: 4200 } });
    const incomingHeaders =
      body.headers && typeof body.headers === 'object' ? body.headers : { 'content-type': 'application/json' };
    const ctx = buildDeliveryContext({
      source: { name: body.source_name ?? 'sample', provider: 'generic', id: null },
      router: body.router ?? { id: null, name: 'default' },
      requestHeaders: incomingHeaders,
      rawBody,
      query: typeof body.query === 'string' ? body.query : '',
      eventType: body.event_type ?? 'test.event',
      eventId: 'evt_preview',
      receivedAt: new Date().toISOString(),
    });

    try {
      const result = applyTransform(body.script, {
        body: rawBody,
        headers: incomingHeaders,
        query: typeof body.query === 'string' ? body.query : '',
        eventType: body.event_type ?? 'test.event',
        sourceName: body.source_name ?? 'sample',
        context: ctx,
      });
      return {
        success: true,
        body: result.body,
        headers: result.headers,
        query: result.query,
        dropped: result.dropped,
        drop_reason: result.dropReason ?? null,
        decisions: result.decisions,
        duration_ms: result.durationMs,
      };
    } catch (err) {
      return reply.status(400).send({ success: false, error: (err as Error).message });
    }
  });
};
