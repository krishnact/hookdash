import type { FastifyPluginAsync } from 'fastify';
import { deliverySettingsBaseSchema, deliverySettingsSchema } from '../config/schema.js';
import {
  getDeliverySettings,
  getDeliverySettingsState,
  resetDeliverySettings,
  saveDeliverySettings,
} from '../delivery/settings.js';

const partialDeliverySettingsSchema = deliverySettingsBaseSchema.partial();

export const settingsRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/settings/retry
  fastify.get('/retry', async () => {
    return getDeliverySettingsState(db, fastify.hookdashConfig?.delivery);
  });

  // PUT /api/settings/retry
  fastify.put('/retry', async (request, reply) => {
    const partialParsed = partialDeliverySettingsSchema.safeParse(request.body);
    if (!partialParsed.success) {
      const message = partialParsed.error.errors
        .map((e) => `${e.path.join('.') || 'body'}: ${e.message}`)
        .join('; ');
      return reply.status(400).send({ error: message });
    }

    const current = getDeliverySettings(db, fastify.hookdashConfig?.delivery);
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

  // DELETE /api/settings/retry — revert to YAML config / built-in defaults
  fastify.delete('/retry', async () => {
    return resetDeliverySettings(db, fastify.hookdashConfig?.delivery);
  });
};
