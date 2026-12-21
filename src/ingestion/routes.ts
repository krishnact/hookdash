import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { normalizeHeaders } from './parser.js';
import { systemState } from '../system-state.js';
import { verifySourceAuthToken } from '../auth-tokens.js';
import { getLiveRuntimeLimits } from '../runtime-limits.js';

interface WebhookParams {
  source: string;
}

/**
 * Webhook ingestion route backed by the durable write-ahead disk spool.
 *
 * Incoming events are written + fsync'd to disk and read back with SHA-256
 * verification BEFORE returning 202 Accepted. PostgreSQL outages or maintenance
 * never cause incoming webhook loss.
 */
export default async function ingestionRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.post<{ Params: WebhookParams }>(
    '/webhook/:source',
    async (request: FastifyRequest<{ Params: WebhookParams }>, reply: FastifyReply) => {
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

      const { source: sourceName } = request.params;
      const headers = normalizeHeaders(
        request.headers as Record<string, string | string[] | undefined>,
      );

      // Self-loop guard: reject webhooks carrying outgoing HookRelay delivery headers
      // unless opted in via ALLOW_WEBHOOK_LOOPS=true or Settings -> Limits.
      if (
        !getLiveRuntimeLimits().allow_webhook_loops &&
        (headers['x-hookrelay-delivery-id'] || headers['x-hookrelay-batch'] === 'true')
      ) {
        fastify.log.warn(
          { source: sourceName, delivery_id: headers['x-hookrelay-delivery-id'] ?? null },
          `[hookrelay] Blocked webhook forwarding loop on "/webhook/${sourceName}"`,
        );
        return reply.status(409).send({
          error:
            'Webhook forwarding loop detected: request already carries outgoing HookRelay delivery headers. Set ALLOW_WEBHOOK_LOOPS=true to allow chaining.',
        });
      }

      const rawBody = (request as FastifyRequest & { rawBody?: Buffer }).rawBody;
      if (!rawBody) {
        return reply.status(400).send({
          error: 'Missing raw body. Ensure @fastify/raw-body is registered.',
        });
      }

      // Enforce named source auth tokens (when one or more tokens are linked to this source)
      const tokenCheck = await verifySourceAuthToken(fastify.db, sourceName, headers);
      if (!tokenCheck.allowed) {
        return reply
          .header('WWW-Authenticate', 'Bearer realm="hookrelay-webhook"')
          .status(401)
          .send({ error: tokenCheck.reason || 'Unauthorized' });
      }

      try {
        const spooled = fastify.webhookSpool.writeAndVerify({
          sourceName,
          headers,
          rawBody,
        });

        return reply.status(202).send({
          event_id: spooled.eventId,
          source: sourceName,
          spooled: true,
          sha256: spooled.sha256,
          received_at: spooled.receivedAt,
        });
      } catch (err) {
        fastify.log.error(err, `Failed to durably spool incoming webhook for "${sourceName}"`);
        return reply.status(503).send({
          error: 'Failed to persist incoming webhook to disk spool; please retry.',
        });
      }
    },
  );
}
