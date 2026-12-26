import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { normalizeHeaders } from './parser.js';
import { systemState } from '../system-state.js';
import { verifySourceAuthToken } from '../auth-tokens.js';
import { getLiveRuntimeLimits } from '../runtime-limits.js';
import { DEFAULT_WORKSPACE_SLUG } from '../workspaces.js';
import { incomingWebhookBody, rawQueryFromRequestUrl } from '../delivery/query-params.js';

interface WebhookParams {
  source: string;
}

interface WorkspaceWebhookParams {
  workspace: string;
  source: string;
}

/**
 * Webhook ingestion routes backed by the durable write-ahead disk spool.
 *
 * Supports:
 * - POST /webhook/:workspace/:source (workspace-scoped)
 * - POST /webhook/:source (maps to the "default" workspace)
 *
 * Incoming events are written + fsync'd to disk and read back with SHA-256
 * verification BEFORE returning 202 Accepted. PostgreSQL outages or maintenance
 * never cause incoming webhook loss.
 */
export default async function ingestionRoutes(fastify: FastifyInstance): Promise<void> {
  const handleWebhook = async (
    request: FastifyRequest,
    reply: FastifyReply,
    workspaceSlug: string,
    sourceName: string,
  ) => {
    if (!systemState.isReady()) {
      const sys = systemState.getState();
      return reply
        .header('Retry-After', '5')
        .header('Cache-Control', 'no-store')
        .status(503)
        .send({
          error:
            sys.mode === 'shutting_down'
              ? 'Instance is shutting down; please retry on another node.'
              : 'Instance is in draining/maintenance mode; please retry on another node.',
          status: sys.mode,
          reason: sys.reason,
        });
    }

    const normalizedWs = (workspaceSlug || DEFAULT_WORKSPACE_SLUG).trim().toLowerCase();
    const headers = normalizeHeaders(
      request.headers as Record<string, string | string[] | undefined>,
    );

    if (
      !getLiveRuntimeLimits().allow_webhook_loops &&
      (headers['x-hookrelay-delivery-id'] || headers['x-hookrelay-batch'] === 'true')
    ) {
      fastify.log.warn(
        { workspace: normalizedWs, source: sourceName, delivery_id: headers['x-hookrelay-delivery-id'] ?? null },
        `[hookrelay] Blocked webhook forwarding loop on "/webhook/${normalizedWs}/${sourceName}"`,
      );
      return reply.status(409).send({
        error:
          'Webhook forwarding loop detected: request already carries outgoing HookRelay delivery headers. Set ALLOW_WEBHOOK_LOOPS=true to allow chaining.',
      });
    }

    const rawBody = incomingWebhookBody(
      request.method,
      (request as FastifyRequest & { rawBody?: Buffer }).rawBody,
    );
    if (!rawBody) {
      return reply.status(400).send({
        error: 'Missing raw body. Ensure @fastify/raw-body is registered.',
      });
    }
    if (request.method === 'GET') {
      headers['x-hookrelay-http-method'] = 'GET';
    }
    const query = rawQueryFromRequestUrl(request.url);

    const tokenCheck = await verifySourceAuthToken(fastify.db, sourceName, headers, normalizedWs);
    if (!tokenCheck.allowed) {
      if (tokenCheck.httpStatus === 503) {
        return reply
          .header('Retry-After', '5')
          .header('Cache-Control', 'no-store')
          .status(503)
          .send({ error: tokenCheck.reason || 'Authorization policy unavailable; please retry.' });
      }
      return reply
        .header('WWW-Authenticate', 'Bearer realm="hookrelay-webhook"')
        .status(401)
        .send({ error: tokenCheck.reason || 'Unauthorized' });
    }

    try {
      const spooled = fastify.webhookSpool.writeAndVerify({
        workspaceSlug: normalizedWs,
        sourceName,
        headers,
        rawBody,
        query,
        authTokenValid: tokenCheck.policy === 'protected' && tokenCheck.allowed,
      });

      return reply.status(202).send({
        event_id: spooled.eventId,
        workspace: normalizedWs,
        source: sourceName,
        spooled: true,
        sha256: spooled.sha256,
        received_at: spooled.receivedAt,
      });
    } catch (err) {
      fastify.log.error(
        err,
        `Failed to durably spool incoming webhook for "${normalizedWs}/${sourceName}"`,
      );
      return reply.status(503).send({
        error: 'Failed to persist incoming webhook to disk spool; please retry.',
      });
    }
  };

  fastify.post<{ Params: WebhookParams }>(
    '/webhook/pool/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, 'ws_site_admin', request.params.source);
    },
  );

  fastify.get<{ Params: WebhookParams }>(
    '/webhook/pool/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, 'ws_site_admin', request.params.source);
    },
  );

  fastify.post<{ Params: { organization: string; workspace: string; source: string } }>(
    '/webhook/:organization/:workspace/:source',
    async (request, reply) => {
      const orgSlug = request.params.organization.trim().toLowerCase();
      const wsSlug = request.params.workspace.trim().toLowerCase();
      const wsRes = await fastify.db.query<{ id: string }>(
        `SELECT w.id
         FROM workspaces w
         JOIN organizations o ON o.id = w.organization_id
         WHERE LOWER(o.slug) = $1 AND LOWER(w.slug) = $2
         LIMIT 1`,
        [orgSlug, wsSlug],
      );
      if (!wsRes.rows[0]) {
        return reply.status(404).send({ error: `Workspace "${orgSlug}/${wsSlug}" not found.` });
      }
      return handleWebhook(request, reply, wsRes.rows[0].id, request.params.source);
    },
  );

  fastify.get<{ Params: { organization: string; workspace: string; source: string } }>(
    '/webhook/:organization/:workspace/:source',
    async (request, reply) => {
      const orgSlug = request.params.organization.trim().toLowerCase();
      const wsSlug = request.params.workspace.trim().toLowerCase();
      const wsRes = await fastify.db.query<{ id: string }>(
        `SELECT w.id
         FROM workspaces w
         JOIN organizations o ON o.id = w.organization_id
         WHERE LOWER(o.slug) = $1 AND LOWER(w.slug) = $2
         LIMIT 1`,
        [orgSlug, wsSlug],
      );
      if (!wsRes.rows[0]) {
        return reply.status(404).send({ error: `Workspace "${orgSlug}/${wsSlug}" not found.` });
      }
      return handleWebhook(request, reply, wsRes.rows[0].id, request.params.source);
    },
  );

  fastify.post<{ Params: WorkspaceWebhookParams }>(
    '/webhook/:workspace/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, request.params.workspace, request.params.source);
    },
  );

  fastify.get<{ Params: WorkspaceWebhookParams }>(
    '/webhook/:workspace/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, request.params.workspace, request.params.source);
    },
  );

  fastify.post<{ Params: WebhookParams }>(
    '/webhook/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, DEFAULT_WORKSPACE_SLUG, request.params.source);
    },
  );

  fastify.get<{ Params: WebhookParams }>(
    '/webhook/:source',
    async (request, reply) => {
      return handleWebhook(request, reply, DEFAULT_WORKSPACE_SLUG, request.params.source);
    },
  );
}
