import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { SUPPORTED_PROVIDERS, SOURCE_NAME_REGEX } from '../config/schema.js';

const createSourceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Source name is required')
    .regex(SOURCE_NAME_REGEX, 'Source name must be lowercase alphanumeric with hyphens'),
  provider: z.enum(SUPPORTED_PROVIDERS).default('generic'),
  signing_secret: z.string().nullable().optional(),
  rate_limit_count: z.number().int().min(1).max(100000).nullable().optional(),
  rate_limit_window_sec: z.number().int().min(1).max(86400).nullable().optional(),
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
  provider: z.enum(SUPPORTED_PROVIDERS).optional(),
  signing_secret: z.string().nullable().optional(),
  rate_limit_count: z.number().int().min(1).max(100000).nullable().optional(),
  rate_limit_window_sec: z.number().int().min(1).max(86400).nullable().optional(),
  active: z.boolean().optional(),
});

interface SourceRow {
  id: string;
  name: string;
  provider: string;
  has_signing_secret: number;
  rate_limit_count: number | null;
  rate_limit_window_sec: number | null;
  active: number;
  created_at: string;
  endpoint_count: number;
  event_count: number;
}

const SOURCE_SELECT_SQL = `
  SELECT
    s.id,
    s.name,
    s.provider,
    CASE WHEN s.signing_secret IS NOT NULL AND s.signing_secret != '' THEN 1 ELSE 0 END AS has_signing_secret,
    s.rate_limit_count,
    s.rate_limit_window_sec,
    s.active,
    s.created_at,
    (SELECT COUNT(ep.id) FROM endpoints ep WHERE ep.source_id = s.id) AS endpoint_count,
    (SELECT COUNT(ev.id) FROM events ev WHERE ev.source_id = s.id) AS event_count
  FROM sources s
`;

function serializeSource(row: SourceRow) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    has_signing_secret: row.has_signing_secret === 1,
    rate_limit_count: row.rate_limit_count ?? null,
    rate_limit_window_sec: row.rate_limit_window_sec ?? null,
    active: row.active,
    created_at: row.created_at,
    endpoint_count: row.endpoint_count,
    event_count: row.event_count,
    webhook_path: `/webhook/${row.name}`,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof e.message === 'string' && e.message.includes('UNIQUE constraint failed'))
  );
}

export const sourceRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/sources
  fastify.get('/', async () => {
    const rows = db
      .prepare(`${SOURCE_SELECT_SQL} ORDER BY s.created_at DESC, s.name ASC`)
      .all() as SourceRow[];

    return rows.map(serializeSource);
  });

  // GET /api/sources/:id
  fastify.get('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db
      .prepare(`${SOURCE_SELECT_SQL} WHERE s.id = ?`)
      .get(id) as SourceRow | undefined;

    if (!row) {
      return reply.status(404).send({ error: 'Source not found' });
    }

    return serializeSource(row);
  });

  // POST /api/sources
  fastify.post('/', async (request, reply) => {
    const parsed = createSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.errors.map((e) => e.message).join('; ');
      return reply.status(400).send({ error: message });
    }

    const { name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active } = parsed.data;
    const id = `src_${nanoid(12)}`;
    const normalizedSecret =
      signing_secret && signing_secret.length > 0 ? signing_secret : null;
    const activeInt = active !== undefined ? (active ? 1 : 0) : 1;

    try {
      db.prepare(
        `INSERT INTO sources (id, name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        name,
        provider,
        normalizedSecret,
        rate_limit_count ?? null,
        rate_limit_window_sec ?? null,
        activeInt,
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply
          .status(409)
          .send({ error: `A source named "${name}" already exists` });
      }
      throw err;
    }

    const created = db
      .prepare(`${SOURCE_SELECT_SQL} WHERE s.id = ?`)
      .get(id) as SourceRow;

    return reply.status(201).send(serializeSource(created));
  });

  // PUT /api/sources/:id
  fastify.put('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = db
      .prepare('SELECT id, name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active FROM sources WHERE id = ?')
      .get(id) as
      | {
          id: string;
          name: string;
          provider: string;
          signing_secret: string | null;
          rate_limit_count: number | null;
          rate_limit_window_sec: number | null;
          active: number;
        }
      | undefined;

    if (!existing) {
      return reply.status(404).send({ error: 'Source not found' });
    }

    const parsed = updateSourceSchema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.errors.map((e) => e.message).join('; ');
      return reply.status(400).send({ error: message });
    }

    const { name, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active } = parsed.data;

    const nextName = name ?? existing.name;
    const nextProvider = provider ?? existing.provider;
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
      db.prepare(
        `UPDATE sources
         SET name = ?, provider = ?, signing_secret = ?, rate_limit_count = ?, rate_limit_window_sec = ?, active = ?
         WHERE id = ?`,
      ).run(nextName, nextProvider, nextSecret, nextRateLimitCount, nextRateLimitWindow, nextActive, id);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply
          .status(409)
          .send({ error: `A source named "${nextName}" already exists` });
      }
      throw err;
    }

    const updated = db
      .prepare(`${SOURCE_SELECT_SQL} WHERE s.id = ?`)
      .get(id) as SourceRow;

    return serializeSource(updated);
  });

  // DELETE /api/sources/:id
  fastify.delete('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };

    const existing = db
      .prepare('SELECT id, name FROM sources WHERE id = ?')
      .get(id) as { id: string; name: string } | undefined;

    if (!existing) {
      return reply.status(404).send({ error: 'Source not found' });
    }

    const eventCountRow = db
      .prepare('SELECT COUNT(id) AS count FROM events WHERE source_id = ?')
      .get(id) as { count: number };

    if (eventCountRow.count > 0) {
      return reply.status(409).send({
        error: `Cannot delete source "${existing.name}" because it has ${eventCountRow.count} recorded event(s). Disable the source or delete its events first.`,
        event_count: eventCountRow.count,
      });
    }

    const endpointCountRow = db
      .prepare('SELECT COUNT(id) AS count FROM endpoints WHERE source_id = ?')
      .get(id) as { count: number };

    db.prepare('DELETE FROM sources WHERE id = ?').run(id);

    return {
      success: true,
      detached_endpoints: endpointCountRow.count,
    };
  });
};
