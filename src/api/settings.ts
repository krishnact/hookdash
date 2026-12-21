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

async function readSavedFilters(db: { query: Function }): Promise<SavedEventFilter[]> {
  const res = await db.query('SELECT value FROM settings WHERE key = $1', [SAVED_FILTERS_KEY]);
  const raw = res.rows[0]?.value;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeSavedFilters(
  db: { query: Function },
  filters: SavedEventFilter[],
): Promise<void> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = EXCLUDED.updated_at`,
    [SAVED_FILTERS_KEY, JSON.stringify(filters)],
  );
}

const partialDeliverySettingsSchema = deliverySettingsBaseSchema.partial();
const partialRetentionSettingsSchema = retentionSettingsBaseSchema.partial();

export const settingsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.get('/retry', async () => {
    return getDeliverySettingsState(db, fastify.hookdashConfig?.delivery);
  });

  fastify.put('/retry', async (request, reply) => {
    const partialParsed = partialDeliverySettingsSchema.safeParse(request.body);
    if (!partialParsed.success) {
      const message = partialParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    const current = await getDeliverySettings(db, fastify.hookdashConfig?.delivery);
    const merged = { ...current, ...partialParsed.data };
    const fullParsed = deliverySettingsSchema.safeParse(merged);
    if (!fullParsed.success) {
      const message = fullParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    return saveDeliverySettings(db, fullParsed.data, fastify.hookdashConfig?.delivery);
  });

  fastify.delete('/retry', async () => {
    return resetDeliverySettings(db, fastify.hookdashConfig?.delivery);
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
      fastify.hookdashConfig?.retention,
    );
    return {
      ...record,
      status: await fastify.retentionCleaner.getStatus(),
    };
  });

  fastify.delete('/retention', async () => {
    const record = await resetRetentionSettings(db, fastify.hookdashConfig?.retention);
    return {
      ...record,
      status: await fastify.retentionCleaner.getStatus(),
    };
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

  // Saved Event Log filters (stored in PostgreSQL settings table — shared across devices)
  fastify.get('/saved-filters', async () => {
    const filters = await readSavedFilters(db);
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

    const existing = await readSavedFilters(db);
    const now = new Date().toISOString();
    const { id, name, state } = parsed.data;

    let saved: SavedEventFilter;
    let next: SavedEventFilter[];

    const matchIdx = existing.findIndex(
      (f) => (id && f.id === id) || f.name.toLowerCase() === name.toLowerCase(),
    );
    if (matchIdx >= 0) {
      saved = { ...existing[matchIdx], name, state, updated_at: now };
      next = [...existing];
      next[matchIdx] = saved;
    } else {
      if (existing.length >= MAX_SAVED_FILTERS) {
        return reply
          .status(400)
          .send({ error: `Maximum of ${MAX_SAVED_FILTERS} saved filters reached. Delete an old filter first.` });
      }
      saved = { id: id || `flt_${nanoid(10)}`, name, state, created_at: now, updated_at: now };
      next = [saved, ...existing];
    }

    await writeSavedFilters(db, next);
    return reply.status(matchIdx >= 0 ? 200 : 201).send({ filter: saved, filters: next });
  });

  fastify.delete('/saved-filters/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await readSavedFilters(db);
    const next = existing.filter((f) => f.id !== id);
    if (next.length === existing.length) {
      return reply.status(404).send({ error: 'Saved filter not found.' });
    }
    await writeSavedFilters(db, next);
    return { success: true, filters: next };
  });
};
