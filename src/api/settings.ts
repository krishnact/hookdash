import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import {
  deliverySettingsBaseSchema,
  deliverySettingsSchema,
  retentionSettingsBaseSchema,
} from '../config/schema.js';
import {
  getDeliverySettings,
  getDeliverySettingsState,
  resetDeliverySettings,
  saveDeliverySettings,
} from '../delivery/settings.js';
import {
  resetRetentionSettings,
  saveRetentionSettings,
} from '../db/retention.js';
import {
  getRuntimeLimitsState,
  partialRuntimeLimitsSchema,
  resetRuntimeLimits,
  saveRuntimeLimits,
} from '../runtime-limits.js';
import { PAYLOAD_FILTER_OPS } from '../delivery/payload-filter.js';

const SAVED_FILTERS_KEY = 'saved_event_filters';
const MAX_SAVED_FILTERS = 50;

const savedPayloadRuleSchema = z.object({
  path: z.string().min(1).max(200),
  op: z.enum(PAYLOAD_FILTER_OPS),
  value: z.string().max(1000).optional(),
});

const savedFilterStateSchema = z.object({
  search: z.string().max(500).default(''),
  selectedSources: z.array(z.string().max(200)).max(200).default([]),
  selectedEndpoints: z.array(z.string().max(200)).max(200).default([]),
  selectedStatuses: z.array(z.string().max(50)).max(20).default([]),
  eventType: z.string().max(200).default(''),
  datePreset: z
    .enum(['all', '15m', '90m', '24h', 'today', 'yesterday', 'older_90m', '7d', '30d', 'custom'])
    .default('all'),
  fromLocal: z.string().max(50).default(''),
  toLocal: z.string().max(50).default(''),
  fromIso: z.string().max(60).default(''),
  toIso: z.string().max(60).default(''),
  payloadRules: z.array(savedPayloadRuleSchema).max(20).default([]),
  filtersExpanded: z.boolean().default(false),
});

const createSavedFilterSchema = z.object({
  id: z.string().min(1).max(60).optional(),
  name: z.string().trim().min(1, 'Filter name is required').max(80),
  state: savedFilterStateSchema,
});

export interface SavedEventFilter {
  id: string;
  name: string;
  state: z.infer<typeof savedFilterStateSchema>;
  created_at: string;
  updated_at: string;
}

async function readSavedFilters(
  db: { query: Function },
  ownerKey: string,
): Promise<SavedEventFilter[]> {
  const res = await db.query(
    `SELECT id, name, state, created_at, updated_at
     FROM user_saved_filters
     WHERE owner_key = $1
     ORDER BY updated_at DESC`,
    [ownerKey],
  );
  if (res.rows.length > 0) {
    return res.rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      state: typeof row.state === 'string' ? JSON.parse(row.state) : row.state,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    }));
  }

  // One-time seamless import of legacy global filters for env admin or anonymous mode
  if (ownerKey.startsWith('env:') || ownerKey === 'anon') {
    const legacyRes = await db.query('SELECT value FROM settings WHERE key = $1', [SAVED_FILTERS_KEY]);
    const raw = legacyRes.rows[0]?.value;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          for (const item of parsed) {
            if (!item?.id || !item?.name || !item?.state) continue;
            await db.query(
              `INSERT INTO user_saved_filters (id, owner_key, name, state, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
               ON CONFLICT (id) DO NOTHING`,
              [
                `${item.id}_${nanoid(4)}`,
                ownerKey,
                String(item.name).slice(0, 80),
                JSON.stringify(item.state),
                item.created_at || new Date().toISOString(),
                item.updated_at || new Date().toISOString(),
              ],
            );
          }
          // Return freshly imported rows
          const migrated = await db.query(
            `SELECT id, name, state, created_at, updated_at
             FROM user_saved_filters
             WHERE owner_key = $1
             ORDER BY updated_at DESC`,
            [ownerKey],
          );
          return migrated.rows.map((row: any) => ({
            id: row.id,
            name: row.name,
            state: typeof row.state === 'string' ? JSON.parse(row.state) : row.state,
            created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
            updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
          }));
        }
      } catch {
        // Ignore malformed legacy payload
      }
    }
  }

  return [];
}

const partialDeliverySettingsSchema = deliverySettingsBaseSchema.partial();
const partialRetentionSettingsSchema = retentionSettingsBaseSchema.partial();

export const settingsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/retry', async () => {
    return getDeliverySettingsState(db, fastify.hookrelayConfig?.delivery);
  });

  fastify.put('/retry', async (request, reply) => {
    const partialParsed = partialDeliverySettingsSchema.safeParse(request.body);
    if (!partialParsed.success) {
      const message = partialParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    const current = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery);
    const merged = { ...current, ...partialParsed.data };
    const fullParsed = deliverySettingsSchema.safeParse(merged);
    if (!fullParsed.success) {
      const message = fullParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    return saveDeliverySettings(db, fullParsed.data, fastify.hookrelayConfig?.delivery);
  });

  fastify.delete('/retry', async () => {
    return resetDeliverySettings(db, fastify.hookrelayConfig?.delivery);
  });

  fastify.get('/retention', async () => {
    return fastify.retentionCleaner.getState();
  });

  fastify.put('/retention', async (request, reply) => {
    const partialParsed = partialRetentionSettingsSchema.safeParse(request.body);
    if (!partialParsed.success) {
      const message = partialParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    const record = await saveRetentionSettings(
      db,
      partialParsed.data,
      fastify.hookrelayConfig?.retention,
    );
    return {
      ...record,
      status: await fastify.retentionCleaner.getStatus(),
    };
  });

  fastify.delete('/retention', async () => {
    const record = await resetRetentionSettings(db, fastify.hookrelayConfig?.retention);
    return {
      ...record,
      status: await fastify.retentionCleaner.getStatus(),
    };
  });

  // Live Runtime Limits & Controls (ENV vars serve as starting defaults; DB overrides apply immediately)
  fastify.get('/limits', async () => {
    return getRuntimeLimitsState(db);
  });

  fastify.put('/limits', async (request, reply) => {
    const parsed = partialRuntimeLimitsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const message = parsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }
    return saveRuntimeLimits(db, parsed.data);
  });

  fastify.delete('/limits', async () => {
    return resetRuntimeLimits(db);
  });

  fastify.post('/retention/run', async (request, reply) => {
    const body = (request.body ?? {}) as { vacuum?: boolean };
    try {
      const result = await fastify.retentionCleaner.runCleanup({
        vacuum: Boolean(body.vacuum),
        force: true,
      });
      return {
        ...result,
        state: await fastify.retentionCleaner.getState(),
      };
    } catch (err) {
      return reply.status(409).send({ error: (err as Error).message });
    }
  });

  // Per-user saved Event Log filters (stored in PostgreSQL user_saved_filters table)
  fastify.get('/saved-filters', async (request) => {
    const ownerKey = request.authUser?.owner_key ?? 'anon';
    const filters = await readSavedFilters(db, ownerKey);
    return { filters };
  });

  fastify.post('/saved-filters', async (request, reply) => {
    const parsed = createSavedFilterSchema.safeParse(request.body);
    if (!parsed.success) {
      const message = parsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    const ownerKey = request.authUser?.owner_key ?? 'anon';
    const existing = await readSavedFilters(db, ownerKey);
    const { id, name, state } = parsed.data;

    const match = existing.find(
      (f) => (id && f.id === id) || f.name.toLowerCase() === name.toLowerCase(),
    );

    let savedId: string;
    if (match) {
      savedId = match.id;
      await db.query(
        `UPDATE user_saved_filters
         SET name = $1, state = $2, updated_at = NOW()
         WHERE id = $3 AND owner_key = $4`,
        [name, JSON.stringify(state), savedId, ownerKey],
      );
    } else {
      if (existing.length >= MAX_SAVED_FILTERS) {
        return reply
          .status(400)
          .send({ error: `Maximum of ${MAX_SAVED_FILTERS} saved filters reached. Delete an old filter first.` });
      }
      savedId = id || `flt_${nanoid(10)}`;
      await db.query(
        `INSERT INTO user_saved_filters (id, owner_key, name, state)
         VALUES ($1, $2, $3, $4)`,
        [savedId, ownerKey, name, JSON.stringify(state)],
      );
    }

    const next = await readSavedFilters(db, ownerKey);
    const saved = next.find((f) => f.id === savedId);
    return reply.status(match ? 200 : 201).send({ filter: saved, filters: next });
  });

  fastify.delete('/saved-filters/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const ownerKey = request.authUser?.owner_key ?? 'anon';
    const res = await db.query(
      'DELETE FROM user_saved_filters WHERE id = $1 AND owner_key = $2 RETURNING id',
      [id, ownerKey],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Saved filter not found.' });
    }
    const next = await readSavedFilters(db, ownerKey);
    return { success: true, filters: next };
  });
};
