import type { FastifyPluginAsync } from 'fastify';
import { eventRoutes } from './events.js';
import { sourceRoutes } from './sources.js';
import { endpointRoutes } from './endpoints.js';
import { statsRoutes } from './stats.js';
import { settingsRoutes } from './settings.js';
import { playgroundRoutes } from './playground.js';
import { diagnosticsRoutes } from './diagnostics.js';
import { cronRoutes } from './cron.js';
import { sseRoutes } from './sse.js';

export const apiRoutes: FastifyPluginAsync = async (fastify) => {
  // Register sub-routes
  await fastify.register(eventRoutes, { prefix: '/events' });
  await fastify.register(sourceRoutes, { prefix: '/sources' });
  await fastify.register(endpointRoutes, { prefix: '/endpoints' });
  await fastify.register(statsRoutes, { prefix: '/stats' });
  await fastify.register(settingsRoutes, { prefix: '/settings' });
  await fastify.register(playgroundRoutes, { prefix: '/playground' });
  await fastify.register(diagnosticsRoutes, { prefix: '/diagnostics' });
  await fastify.register(cronRoutes, { prefix: '/cron-jobs' });
  await fastify.register(sseRoutes);

  // Health check route
  fastify.get('/health', async () => {
    return {
      status: 'ok',
      version: '0.1.0',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      rate_limiter: fastify.rateLimiter?.getStatus() ?? {
        backend: 'memory',
        redis_configured: false,
        redis_connected: false,
        key_prefix: 'hookdash:rl',
      },
    };
  });
};
