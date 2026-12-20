import type { FastifyPluginAsync } from 'fastify';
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
};
