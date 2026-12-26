import type { FastifyPluginAsync } from 'fastify';
import { eventRoutes } from './events.js';
import { sourceRoutes } from './sources.js';
import { endpointRoutes } from './endpoints.js';
import { routerRoutes } from './routers.js';
import { statsRoutes } from './stats.js';
import { settingsRoutes } from './settings.js';
import { playgroundRoutes } from './playground.js';
import { diagnosticsRoutes } from './diagnostics.js';
import { cronRoutes } from './cron.js';
import { authTokenRoutes } from './auth-tokens.js';
import { backupRoutes } from './backup.js';
import { systemRoutes, evaluateReadiness } from './system.js';
import { sseRoutes } from './sse.js';
import { authRoutes } from './auth.js';
import { userRoutes } from './users.js';
import { oidcAdminRoutes, oidcPublicRoutes } from './oidc.js';
import { workspaceRoutes } from './workspaces.js';
import { adminRoutes } from './admin.js';
import { organizationRoutes } from './organizations.js';
import { invitationPublicRoutes } from './invitations.js';

export const apiRoutes: FastifyPluginAsync = async (fastify) => {
  // Register sub-routes
  await fastify.register(authRoutes, { prefix: '/auth' });
  await fastify.register(oidcPublicRoutes, { prefix: '/auth/oidc' });
  await fastify.register(userRoutes, { prefix: '/users' });
  await fastify.register(oidcAdminRoutes, { prefix: '/oidc-providers' });
  await fastify.register(workspaceRoutes, { prefix: '/workspaces' });
  await fastify.register(adminRoutes, { prefix: '/admin' });
  await fastify.register(organizationRoutes, { prefix: '/organizations' });
  await fastify.register(invitationPublicRoutes, { prefix: '/invitations' });
  await fastify.register(eventRoutes, { prefix: '/events' });
  await fastify.register(sourceRoutes, { prefix: '/sources' });
  await fastify.register(endpointRoutes, { prefix: '/endpoints' });
  await fastify.register(routerRoutes, { prefix: '/routers' });
  await fastify.register(statsRoutes, { prefix: '/stats' });
  await fastify.register(settingsRoutes, { prefix: '/settings' });
  await fastify.register(playgroundRoutes, { prefix: '/playground' });
  await fastify.register(diagnosticsRoutes, { prefix: '/diagnostics' });
  await fastify.register(cronRoutes, { prefix: '/cron-jobs' });
  await fastify.register(authTokenRoutes, { prefix: '/auth-tokens' });
  await fastify.register(backupRoutes, { prefix: '/backup' });
  await fastify.register(systemRoutes, { prefix: '/system' });
  await fastify.register(sseRoutes);

  // Readiness-aware health check route (returns 503 when draining/shutting down/DB unhealthy)
  fastify.get('/health', async (_request, reply) => {
    const result = await evaluateReadiness(fastify);
    return reply
      .header('Cache-Control', 'no-store')
      .status(result.httpStatus)
      .send(result.body);
  });
};
