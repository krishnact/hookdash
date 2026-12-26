import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { SUPPORTED_PROVIDERS, SOURCE_NAME_REGEX } from '../config/schema.js';
import {
  isArtifactLocked,
  LOCKED_HTTP_STATUS,
  parseUnlockRequest,
  serializeLockFields,
} from '../artifact-lock.js';
import { requireWorkspace } from '../workspaces.js';
import { parseArtifactNotes } from '../artifact-meta.js';
import { attachSourceToDefaultRouter, type Queryable } from '../default-router.js';
import { invalidateRouteCache } from '../routing.js';
import { toIsoTimestamp } from '../timestamps.js';

const createSourceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Source name is required')
    .regex(SOURCE_NAME_REGEX, 'Source name must be lowercase alphanumeric with hyphens'),
  notes: z.string().max(4000).nullable().optional(),
  provider: z.enum(SUPPORTED_PROVIDERS).default('generic'),
  signing_secret: z.string().nullable().optional(),
  rate_limit_count: z.number().int().min(1).max(100000).nullable().optional(),
  rate_limit_window_sec: z.number().int().min(1).max(86400).nullable().optional(),
  allow_get: z.boolean().optional(),
  active: z.boolean().optional(),
}).refine(
  (d) =>
    (d.rate_limit_count == null && d.rate_limit_window_sec == null) ||
    (d.rate_limit_count != null && d.rate_limit_window_sec != null),
  { message: 'Both rate_limit_count and rate_limit_window_sec must be provided together (or both omitted/null).' },
);

const updateSourceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Source name cannot be empty')
    .regex(SOURCE_NAME_REGEX, 'Source name must be lowercase alphanumeric with hyphens')
    .optional(),
  notes: z.string().max(4000).nullable().optional(),
  provider: z.enum(SUPPORTED_PROVIDERS).optional(),
  signing_secret: z.string().nullable().optional(),
  rate_limit_count: z.number().int().min(1).max(100000).nullable().optional(),
  rate_limit_window_sec: z.number().int().min(1).max(86400).nullable().optional(),
  allow_get: z.boolean().optional(),
  active: z.boolean().optional(),
});

interface SourceRow {
  id: string;
  workspace_id: string;
  workspace_slug: string;
  name: string;
  notes: string | null;
  provider: string;
  has_signing_secret: number;
  rate_limit_count: number | null;
  rate_limit_window_sec: number | null;
  allow_get: number;
  active: number;
  locked: number;
  unlocked_until: Date | string | null;
  locked_by: string | null;
  locked_at: Date | string | null;
  created_at: Date | string;
  endpoint_count: string | number;
  event_count: string | number;
  auth_token_count: string | number;
}

export interface PortableImportResult {
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}

export function serializePortableSource(row: any, includeSecrets = false) {
  return {
    name: row.name,
    notes: row.notes ?? null,
    provider: row.provider,
    ...(includeSecrets && row.signing_secret ? { signing_secret: row.signing_secret } : {}),
    rate_limit_count: row.rate_limit_count ?? null,
    rate_limit_window_sec: row.rate_limit_window_sec ?? null,
    allow_get: Number(row.allow_get) === 1,
    active: Number(row.active) === 1,
  };
}

export async function importPortableSources(
  db: Queryable,
  workspaceId: string,
  list: unknown[],
): Promise<PortableImportResult> {
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let i = 0; i < list.length; i++) {
    const parsed = createSourceSchema.safeParse(list[i]);
    if (!parsed.success) {
      skipped++;
      errors.push(`Source #${i + 1}: ${parsed.error.errors.map((e) => e.message).join('; ')}`);
      continue;
    }
    const s = parsed.data;
    const notes = parseArtifactNotes(s.notes);
    if (!notes.ok) {
      skipped++;
      errors.push(`Source #${i + 1}: ${notes.error}`);
      continue;
    }
    const existing = await db.query(
      'SELECT id, signing_secret, locked, unlocked_until FROM sources WHERE workspace_id = $1 AND name = $2',
      [workspaceId, s.name],
    );
    if (existing.rows[0]) {
      if (isArtifactLocked(existing.rows[0])) {
        skipped++;
        errors.push(`Source #${i + 1}: source "${s.name}" is locked; temporarily unlock it first.`);
        continue;
      }
      const nextSecret =
        s.signing_secret !== undefined ? (s.signing_secret || null) : existing.rows[0].signing_secret;
      await db.query(
        `UPDATE sources
         SET notes = $1, provider = $2, signing_secret = $3, rate_limit_count = $4, rate_limit_window_sec = $5, allow_get = $6, active = $7
         WHERE id = $8 AND workspace_id = $9`,
        [
          notes.value,
          s.provider,
          nextSecret,
          s.rate_limit_count ?? null,
          s.rate_limit_window_sec ?? null,
          s.allow_get ? 1 : 0,
          s.active === false ? 0 : 1,
          existing.rows[0].id,
          workspaceId,
        ],
      );
      updated++;
    } else {
      const sourceId = `src_${nanoid(12)}`;
      await db.query(
        `INSERT INTO sources (id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          sourceId,
          workspaceId,
          s.name,
          notes.value,
          s.provider,
          s.signing_secret || null,
          s.rate_limit_count ?? null,
          s.rate_limit_window_sec ?? null,
          s.allow_get ? 1 : 0,
          s.active === false ? 0 : 1,
        ],
      );
      await attachSourceToDefaultRouter(db, workspaceId, sourceId);
      created++;
    }
  }

  return { created, updated, skipped, errors };
}

const SOURCE_SELECT_SQL = `
  SELECT
    s.id,
    s.workspace_id,
    COALESCE(w.slug, 'default') AS workspace_slug,
    s.name,
    s.notes,
    s.provider,
    CASE WHEN s.signing_secret IS NOT NULL AND s.signing_secret != '' THEN 1 ELSE 0 END AS has_signing_secret,
    s.rate_limit_count,
    s.rate_limit_window_sec,
    s.allow_get,
    s.active,
    s.locked,
    s.unlocked_until,
    s.locked_by,
    s.locked_at,
    s.created_at,
    (SELECT COUNT(DISTINCT re.endpoint_id)::text
       FROM router_sources rs
       JOIN router_endpoints re ON re.router_id = rs.router_id
      WHERE rs.source_id = s.id) AS endpoint_count,
    (SELECT COUNT(ev.id)::text FROM events ev WHERE ev.source_id = s.id) AS event_count,
    (SELECT COUNT(sat.token_id)::text FROM source_auth_tokens sat WHERE sat.source_id = s.id) AS auth_token_count
  FROM sources s
  LEFT JOIN workspaces w ON w.id = s.workspace_id
`;

function serializeSource(row: SourceRow) {
  const wsSlug = row.workspace_slug || 'default';
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    workspace_slug: wsSlug,
    name: row.name,
    notes: row.notes ?? null,
    provider: row.provider,
    has_signing_secret: Number(row.has_signing_secret) === 1,
    rate_limit_count: row.rate_limit_count ?? null,
    rate_limit_window_sec: row.rate_limit_window_sec ?? null,
    allow_get: Number(row.allow_get) === 1,
    active: Number(row.active),
    ...serializeLockFields(row),
    created_at: toIsoTimestamp(row.created_at) ?? String(row.created_at),
    endpoint_count: Number(row.endpoint_count),
    event_count: Number(row.event_count),
    auth_token_count: Number(row.auth_token_count ?? 0),
    webhook_path: wsSlug === 'default' ? `/webhook/${row.name}` : `/webhook/${wsSlug}/${row.name}`,
    scoped_webhook_path: `/webhook/${wsSlug}/${row.name}`,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: string }).code === '23505';
}

export const sourceRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/sources
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const res = await db.query<SourceRow>(
      `${SOURCE_SELECT_SQL} WHERE s.workspace_id = $1 ORDER BY s.created_at DESC, s.name ASC`,
      [ws.id],
    );
    return res.rows.map(serializeSource);
  });

  // GET /api/sources/export — download portable sources JSON
  fastify.get('/export', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const query = (request.query ?? {}) as { include_secrets?: string };
    const includeSecrets = query.include_secrets === 'true';
    const res = await db.query(
      `SELECT name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active
       FROM sources
       WHERE workspace_id = $1
       ORDER BY name ASC`,
      [ws.id],
    );
    const sources = res.rows.map((r: any) => serializePortableSource(r, includeSecrets));

    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="hookrelay-sources-${ws.slug}-${dateTag}.json"`)
      .send({
        format: 'hookrelay-sources',
        version: 1,
        workspace: ws.slug,
        exported_at: new Date().toISOString(),
        includes_secrets: includeSecrets,
        sources,
      });
  });

  // POST /api/sources/import — idempotent upsert by (workspace_id, name)
  fastify.post('/import', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const raw = request.body as any;
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.sources)
        ? raw.sources
        : [];
    if (list.length === 0) {
      return reply.status(400).send({ error: 'No sources found in import payload. Expected { sources: [...] }.' });
    }

    const result = await importPortableSources(db, ws.id, list);
    return { success: true, ...result };
  });

  // GET /api/sources/:id
  fastify.get('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const res = await db.query<SourceRow>(`${SOURCE_SELECT_SQL} WHERE s.id = $1 AND s.workspace_id = $2`, [id, ws.id]);
    if (!res.rows[0]) {
      return reply.status(404).send({ error: 'Source not found' });
    }
    return serializeSource(res.rows[0]);
  });

  // POST /api/sources
  fastify.post('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = createSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.errors.map((e) => e.message).join('; ');
      return reply.status(400).send({ error: message });
    }

    const { name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active } = parsed.data;
    const parsedNotes = parseArtifactNotes(notes);
    if (!parsedNotes.ok) {
      return reply.status(400).send({ error: parsedNotes.error });
    }
    const id = `src_${nanoid(12)}`;
    const normalizedSecret = signing_secret && signing_secret.length > 0 ? signing_secret : null;
    const activeInt = active !== undefined ? (active ? 1 : 0) : 1;

    try {
      await db.query(
        `INSERT INTO sources (id, organization_id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          id,
          ws.organization_id,
          ws.id,
          name,
          parsedNotes.value,
          provider,
          normalizedSecret,
          rate_limit_count ?? null,
          rate_limit_window_sec ?? null,
          allow_get ? 1 : 0,
          activeInt,
        ],
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply.status(409).send({ error: `A source named "${name}" already exists in workspace "${ws.slug}"` });
      }
      throw err;
    }

    await attachSourceToDefaultRouter(db, ws.id, id);
    const created = await db.query<SourceRow>(`${SOURCE_SELECT_SQL} WHERE s.id = $1`, [id]);
    return reply.status(201).send(serializeSource(created.rows[0]));
  });

  // PUT /api/sources/:id
  fastify.put('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };

    const existingRes = await db.query(
      'SELECT id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active, locked, unlocked_until FROM sources WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Source not found' });
    }
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Source "${existing.name}" is locked. An admin must temporarily unlock it before making changes.`,
      });
    }

    const parsed = updateSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.errors.map((e) => e.message).join('; ');
      return reply.status(400).send({ error: message });
    }

    const { name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active } = parsed.data;

    const nextName = name ?? existing.name;
    let nextNotes = existing.notes ?? null;
    if (notes !== undefined) {
      const parsedNotes = parseArtifactNotes(notes);
      if (!parsedNotes.ok) {
        return reply.status(400).send({ error: parsedNotes.error });
      }
      nextNotes = parsedNotes.value;
    }
    const nextProvider = provider ?? existing.provider;
    const nextAllowGet = allow_get !== undefined ? (allow_get ? 1 : 0) : Number(existing.allow_get);
    const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;
    let nextSecret = existing.signing_secret;
    if (signing_secret !== undefined) {
      nextSecret = signing_secret && signing_secret.length > 0 ? signing_secret : null;
    }

    let nextRateLimitCount = existing.rate_limit_count;
    let nextRateLimitWindow = existing.rate_limit_window_sec;
    if (rate_limit_count !== undefined || rate_limit_window_sec !== undefined) {
      const hasCount = rate_limit_count != null;
      const hasWindow = rate_limit_window_sec != null;
      if (hasCount !== hasWindow) {
        return reply.status(400).send({
          error: 'Both rate_limit_count and rate_limit_window_sec must be provided together (or both omitted/null).',
        });
      }
      nextRateLimitCount = rate_limit_count ?? null;
      nextRateLimitWindow = rate_limit_window_sec ?? null;
    }

    try {
      await db.query(
        `UPDATE sources
         SET name = $1, notes = $2, provider = $3, signing_secret = $4, rate_limit_count = $5, rate_limit_window_sec = $6, allow_get = $7, active = $8
         WHERE id = $9`,
        [nextName, nextNotes, nextProvider, nextSecret, nextRateLimitCount, nextRateLimitWindow, nextAllowGet, nextActive, id],
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply.status(409).send({ error: `A source named "${nextName}" already exists` });
      }
      throw err;
    }

    const updated = await db.query<SourceRow>(`${SOURCE_SELECT_SQL} WHERE s.id = $1`, [id]);
    return serializeSource(updated.rows[0]);
  });

  // DELETE /api/sources/:id
  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };

    const existingRes = await db.query(
      'SELECT id, name, locked, unlocked_until FROM sources WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Source not found' });
    }
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Source "${existing.name}" is locked. An admin must temporarily unlock it before deleting.`,
      });
    }

    const eventCountRes = await db.query<{ count: string }>(
      'SELECT COUNT(id)::text AS count FROM events WHERE source_id = $1',
      [id],
    );
    const eventCount = Number(eventCountRes.rows[0]?.count ?? 0);
    if (eventCount > 0) {
      return reply.status(409).send({
        error: `Cannot delete source "${existing.name}" because it has ${eventCount} recorded event(s). Disable the source or delete its events first.`,
        event_count: eventCount,
      });
    }

    const epCountRes = await db.query<{ count: string }>(
      `SELECT COUNT(DISTINCT re.endpoint_id)::text AS count
       FROM router_sources rs
       JOIN router_endpoints re ON re.router_id = rs.router_id
       WHERE rs.source_id = $1`,
      [id],
    );

    await db.query('DELETE FROM sources WHERE id = $1', [id]);
    await invalidateRouteCache(ws.id);
    return {
      success: true,
      detached_endpoints: Number(epCountRes.rows[0]?.count ?? 0),
    };
  });

  // POST /api/sources/:id/lock (admin only)
  fastify.post('/:id/lock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const actor = request.authUser?.username ?? 'admin';
    const res = await db.query(
      `UPDATE sources
       SET locked = 1, unlocked_until = NULL, locked_by = $1, locked_at = NOW()
       WHERE id = $2 AND workspace_id = $3
       RETURNING id`,
      [actor, id, ws.id],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Source not found' });
    }
    const updated = await db.query<SourceRow>(`${SOURCE_SELECT_SQL} WHERE s.id = $1`, [id]);
    return serializeSource(updated.rows[0]);
  });

  // POST /api/sources/:id/unlock (admin only — defaults to 4-hour temporary unlock)
  fastify.post('/:id/unlock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const parsed = parseUnlockRequest(request.body);
    if (!parsed.ok) {
      return reply.status(400).send({ error: parsed.error });
    }

    const res = parsed.permanent
      ? await db.query(
          `UPDATE sources
           SET locked = 0, unlocked_until = NULL, locked_by = NULL, locked_at = NULL
           WHERE id = $1 AND workspace_id = $2
           RETURNING id`,
          [id, ws.id],
        )
      : await db.query(
          `UPDATE sources
           SET locked = 1, unlocked_until = $1::timestamptz
           WHERE id = $2 AND workspace_id = $3
           RETURNING id`,
          [parsed.unlockedUntil, id, ws.id],
        );

    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Source not found' });
    }
    const updated = await db.query<SourceRow>(`${SOURCE_SELECT_SQL} WHERE s.id = $1`, [id]);
    return serializeSource(updated.rows[0]);
  });
};
