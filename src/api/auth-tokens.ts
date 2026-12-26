import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { withTransaction } from '../db/connection.js';
import {
  generateAuthToken,
  getTokenPrefix,
  hashAuthToken,
  invalidateAuthTokenCache,
} from '../auth-tokens.js';
import { requireWorkspace } from '../workspaces.js';

const createTokenSchema = z.object({
  name: z.string().trim().min(1, 'Token name is required').max(120),
  token: z.string().trim().min(16, 'Custom token must be at least 16 characters').max(256).optional(),
  source_ids: z.array(z.string().min(1)).optional(),
  expires_at: z.string().datetime().nullable().optional(),
  active: z.boolean().optional(),
});

const updateTokenSchema = z.object({
  name: z.string().trim().min(1, 'Token name cannot be empty').max(120).optional(),
  source_ids: z.array(z.string().min(1)).optional(),
  expires_at: z.string().datetime().nullable().optional(),
  active: z.boolean().optional(),
});

function isUniqueError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

async function fetchTokens(db: any, workspaceId: string, filterId?: string) {
  const params: unknown[] = [workspaceId];
  const where = filterId
    ? (params.push(filterId), 'WHERE t.workspace_id = $1 AND t.id = $2')
    : 'WHERE t.workspace_id = $1';
  const res = await db.query(
    `SELECT
       t.id, t.workspace_id, t.name, t.token_prefix, t.active, t.expires_at, t.last_used_at, t.created_at,
       COALESCE(
         JSON_AGG(
           JSON_BUILD_OBJECT('id', s.id, 'name', s.name)
           ORDER BY s.name ASC
         ) FILTER (WHERE s.id IS NOT NULL),
         '[]'::json
       ) AS sources
     FROM auth_tokens t
     LEFT JOIN source_auth_tokens sat ON sat.token_id = t.id
     LEFT JOIN sources s ON s.id = sat.source_id
     ${where}
     GROUP BY t.id
     ORDER BY t.created_at DESC, t.name ASC`,
    params,
  );

  return res.rows.map((r: any) => {
    const expiresAt = toIso(r.expires_at);
    const isExpired = Boolean(expiresAt && Date.parse(expiresAt) <= Date.now());
    return {
      id: r.id,
      workspace_id: r.workspace_id,
      name: r.name,
      token_prefix: r.token_prefix,
      active: Number(r.active) === 1,
      expired: isExpired,
      expires_at: expiresAt,
      last_used_at: toIso(r.last_used_at),
      created_at: toIso(r.created_at),
      sources: Array.isArray(r.sources) ? r.sources : [],
    };
  });
}

export const authTokenRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/auth-tokens
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    return fetchTokens(db, ws.id);
  });

  // POST /api/auth-tokens — returns plaintext `token` ONCE
  fastify.post('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = createTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const { name, token: customToken, source_ids, expires_at, active } = parsed.data;
    const generated = customToken
      ? {
          plaintext: customToken,
          hash: hashAuthToken(customToken),
          prefix: getTokenPrefix(customToken),
        }
      : generateAuthToken();

    const id = `tok_${nanoid(12)}`;
    const uniqueSourceIds = [...new Set(source_ids ?? [])];

    try {
      await withTransaction(async (client) => {
        if (uniqueSourceIds.length > 0) {
          const validSrc = await client.query<{ id: string }>(
            'SELECT id FROM sources WHERE organization_id = $1 AND id = ANY($2::text[])',
            [ws.organization_id, uniqueSourceIds],
          );
          if (validSrc.rows.length !== uniqueSourceIds.length) {
            const err = new Error('SOURCE_SCOPE_ERR');
            throw err;
          }
        }
        await client.query(
          `INSERT INTO auth_tokens (id, organization_id, workspace_id, name, token_hash, token_prefix, active, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            id,
            ws.organization_id,
            ws.id,
            name,
            generated.hash,
            generated.prefix,
            active === false ? 0 : 1,
            expires_at ?? null,
          ],
        );

        for (const sourceId of uniqueSourceIds) {
          await client.query(
            `INSERT INTO source_auth_tokens (source_id, token_id)
             VALUES ($1, $2)
             ON CONFLICT (source_id, token_id) DO NOTHING`,
            [sourceId, id],
          );
        }
      });
    } catch (err) {
      if ((err as Error).message === 'SOURCE_SCOPE_ERR') {
        return reply.status(400).send({ error: 'One or more selected source IDs do not belong to this workspace.' });
      }
      if (isUniqueError(err)) {
        return reply.status(409).send({ error: 'A token with that name or value already exists.' });
      }
      if ((err as { code?: string }).code === '23503') {
        return reply.status(400).send({ error: 'One or more selected source IDs do not exist.' });
      }
      throw err;
    }

    invalidateAuthTokenCache();
    const [created] = await fetchTokens(db, ws.id, id);
    return reply.status(201).send({
      ...created,
      token: generated.plaintext,
    });
  });

  // PUT /api/auth-tokens/:id
  fastify.put('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existingRes = await db.query('SELECT * FROM auth_tokens WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Auth token not found' });
    }

    const parsed = updateTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const data = parsed.data;
    const nextName = data.name ?? existing.name;
    const nextActive = data.active !== undefined ? (data.active ? 1 : 0) : existing.active;
    const nextExpiresAt =
      'expires_at' in data ? (data.expires_at ?? null) : existing.expires_at;

    try {
      await withTransaction(async (client) => {
        if (data.source_ids !== undefined && data.source_ids.length > 0) {
          const uniqueIds = [...new Set(data.source_ids)];
          const validSrc = await client.query<{ id: string }>(
            'SELECT id FROM sources WHERE workspace_id = $1 AND id = ANY($2::text[])',
            [ws.id, uniqueIds],
          );
          if (validSrc.rows.length !== uniqueIds.length) {
            throw new Error('SOURCE_SCOPE_ERR');
          }
        }
        await client.query(
          `UPDATE auth_tokens
           SET name = $1, active = $2, expires_at = $3
           WHERE id = $4 AND workspace_id = $5`,
          [nextName, nextActive, nextExpiresAt, id, ws.id],
        );

        if (data.source_ids !== undefined) {
          await client.query('DELETE FROM source_auth_tokens WHERE token_id = $1', [id]);
          const uniqueSourceIds = [...new Set(data.source_ids)];
          for (const sourceId of uniqueSourceIds) {
            await client.query(
              `INSERT INTO source_auth_tokens (source_id, token_id)
               VALUES ($1, $2)
               ON CONFLICT (source_id, token_id) DO NOTHING`,
              [sourceId, id],
            );
          }
        }
      });
    } catch (err) {
      if ((err as Error).message === 'SOURCE_SCOPE_ERR') {
        return reply.status(400).send({ error: 'One or more selected source IDs do not belong to this workspace.' });
      }
      if (isUniqueError(err)) {
        return reply.status(409).send({ error: `A token named "${nextName}" already exists.` });
      }
      if ((err as { code?: string }).code === '23503') {
        return reply.status(400).send({ error: 'One or more selected source IDs do not exist.' });
      }
      throw err;
    }

    invalidateAuthTokenCache();
    const [updated] = await fetchTokens(db, ws.id, id);
    return updated;
  });

  // POST /api/auth-tokens/:id/rotate — generates a new secret while keeping linked sources
  fastify.post('/:id/rotate', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const generated = generateAuthToken();
    const res = await db.query(
      `UPDATE auth_tokens
       SET token_hash = $1, token_prefix = $2, active = 1
       WHERE id = $3 AND workspace_id = $4
       RETURNING id`,
      [generated.hash, generated.prefix, id, ws.id],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Auth token not found' });
    }

    invalidateAuthTokenCache();
    const [updated] = await fetchTokens(db, ws.id, id);
    return {
      ...updated,
      token: generated.plaintext,
    };
  });

  // DELETE /api/auth-tokens/:id
  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const res = await db.query('DELETE FROM auth_tokens WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Auth token not found' });
    }

    invalidateAuthTokenCache();
    return { success: true };
  });
};
