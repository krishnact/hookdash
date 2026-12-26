import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { computeNextRun, validateCronExpression, type CronJobRow } from '../cron/scheduler.js';
import { validateCronSql } from '../cron/sql-guard.js';
import { requireWorkspace } from '../workspaces.js';

const targetTypeSchema = z.enum(['http', 'webhook', 'sql']);
const methodSchema = z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('POST');

const createCronSchema = z.object({
  name: z.string().trim().min(1, 'Job name is required').max(120),
  schedule: z.string().trim().min(1, 'Cron schedule is required'),
  target_type: targetTypeSchema.default('http'),
  source_name: z.string().trim().nullable().optional(),
  target_url: z.string().url().nullable().optional(),
  method: methodSchema.optional(),
  headers: z.record(z.string()).nullable().optional(),
  payload: z.string().nullable().optional(),
  sql_query: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

const updateCronSchema = createCronSchema.partial();

function serializeJob(row: CronJobRow) {
  return {
    ...row,
    headers: row.headers ? JSON.parse(row.headers) : null,
    enabled: Number(row.enabled) === 1,
    last_run_at: row.last_run_at instanceof Date ? row.last_run_at.toISOString() : row.last_run_at,
    next_run_at: row.next_run_at instanceof Date ? row.next_run_at.toISOString() : row.next_run_at,
    running_since: row.running_since instanceof Date ? row.running_since.toISOString() : row.running_since,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

export const cronRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const res = await db.query<CronJobRow>(
      'SELECT * FROM cron_jobs WHERE workspace_id = $1 ORDER BY created_at DESC',
      [ws.id],
    );
    return res.rows.map(serializeJob);
  });

  fastify.post('/validate', async (request, reply) => {
    const body = (request.body ?? {}) as { schedule?: string };
    const result = validateCronExpression(body.schedule ?? '', 3);
    if (!result.valid) {
      return reply.status(400).send(result);
    }
    return result;
  });

  fastify.post('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const parsed = createCronSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const data = parsed.data;
    const exprCheck = validateCronExpression(data.schedule, 1);
    if (!exprCheck.valid) {
      return reply.status(400).send({ error: `Invalid cron expression: ${exprCheck.error}` });
    }

    if (data.target_type === 'http' && !data.target_url) {
      return reply.status(400).send({ error: 'target_url is required for HTTP cron jobs' });
    }
    if (data.target_type === 'webhook' && !data.source_name) {
      return reply.status(400).send({ error: 'source_name is required for webhook cron jobs' });
    }
    if (data.target_type === 'sql' && !data.sql_query?.trim()) {
      return reply.status(400).send({ error: 'sql_query is required for SQL cron jobs' });
    }
    if (data.target_type === 'sql') {
      if (!request.authUser?.is_site_admin_org || request.authUser.org_role === 'support') {
        return reply.status(403).send({ error: 'SQL cron jobs are restricted to Site Admin.' });
      }
      const sqlCheck = validateCronSql(data.sql_query ?? '');
      if (!sqlCheck.ok) {
        return reply.status(400).send({ error: sqlCheck.error });
      }
    }

    const id = `cron_${nanoid(12)}`;
    const nextRun = computeNextRun(data.schedule).toISOString();

    try {
      await db.query(
        `INSERT INTO cron_jobs (
           id, organization_id, workspace_id, name, schedule, target_type, source_name, target_url, method,
           headers, payload, sql_query, enabled, next_run_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          id,
          ws.organization_id,
          ws.id,
          data.name,
          data.schedule.trim(),
          data.target_type,
          data.source_name || null,
          data.target_url || null,
          data.method ?? 'POST',
          data.headers ? JSON.stringify(data.headers) : null,
          data.payload ?? null,
          data.sql_query ?? null,
          data.enabled === false ? 0 : 1,
          nextRun,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `A cron job named "${data.name}" already exists in workspace "${ws.slug}"` });
      }
      throw err;
    }

    const created = await db.query<CronJobRow>('SELECT * FROM cron_jobs WHERE id = $1', [id]);
    return reply.status(201).send(serializeJob(created.rows[0]));
  });

  fastify.put('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existingRes = await db.query<CronJobRow>(
      'SELECT * FROM cron_jobs WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Cron job not found' });
    }

    const parsed = updateCronSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const data = parsed.data;
    const nextSchedule = data.schedule ?? existing.schedule;
    const exprCheck = validateCronExpression(nextSchedule, 1);
    if (!exprCheck.valid) {
      return reply.status(400).send({ error: `Invalid cron expression: ${exprCheck.error}` });
    }

    const nextTargetType = data.target_type ?? existing.target_type;
    const nextName = data.name ?? existing.name;
    const nextSourceName = 'source_name' in data ? data.source_name || null : existing.source_name;
    const nextTargetUrl = 'target_url' in data ? data.target_url || null : existing.target_url;
    const nextMethod = data.method ?? existing.method;
    const nextHeaders =
      'headers' in data ? (data.headers ? JSON.stringify(data.headers) : null) : existing.headers;
    const nextPayload = 'payload' in data ? data.payload ?? null : existing.payload;
    const nextSqlQuery = 'sql_query' in data ? data.sql_query ?? null : existing.sql_query;
    const nextEnabled = data.enabled !== undefined ? (data.enabled ? 1 : 0) : existing.enabled;
    const nextRun = computeNextRun(nextSchedule).toISOString();

    if (nextTargetType === 'sql') {
      if (!request.authUser?.is_site_admin_org || request.authUser.org_role === 'support') {
        return reply.status(403).send({ error: 'SQL cron jobs are restricted to Site Admin.' });
      }
      const sqlCheck = validateCronSql(nextSqlQuery ?? '');
      if (!sqlCheck.ok) {
        return reply.status(400).send({ error: sqlCheck.error });
      }
    }

    try {
      await db.query(
        `UPDATE cron_jobs
         SET name = $1, schedule = $2, target_type = $3, source_name = $4, target_url = $5,
             method = $6, headers = $7, payload = $8, sql_query = $9, enabled = $10,
             next_run_at = $11, updated_at = NOW()
         WHERE id = $12`,
        [
          nextName, nextSchedule, nextTargetType, nextSourceName, nextTargetUrl,
          nextMethod, nextHeaders, nextPayload, nextSqlQuery, nextEnabled, nextRun, id,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `A cron job named "${nextName}" already exists` });
      }
      throw err;
    }

    const updated = await db.query<CronJobRow>('SELECT * FROM cron_jobs WHERE id = $1', [id]);
    return serializeJob(updated.rows[0]);
  });

  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const result = await db.query(
      'DELETE FROM cron_jobs WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    if ((result.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Cron job not found' });
    }
    return { success: true };
  });

  fastify.post('/:id/run', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const own = await db.query('SELECT id FROM cron_jobs WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if ((own.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Cron job not found' });
    }
    try {
      return await fastify.cronScheduler.runJobById(id);
    } catch (err) {
      const msg = (err as Error).message;
      return reply.status(msg.includes('not found') ? 404 : 500).send({ error: msg });
    }
  });

  fastify.get('/:id/runs', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const own = await db.query('SELECT id FROM cron_jobs WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if ((own.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Cron job not found' });
    }
    const res = await db.query(
      'SELECT * FROM cron_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 30',
      [id],
    );
    return res.rows.map((r: any) => ({
      ...r,
      started_at: r.started_at instanceof Date ? r.started_at.toISOString() : r.started_at,
      finished_at: r.finished_at instanceof Date ? r.finished_at.toISOString() : r.finished_at,
    }));
  });
};
