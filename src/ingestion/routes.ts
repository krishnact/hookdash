import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { normalizeHeaders } from './parser.js';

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
      const { source: sourceName } = request.params;

      const rawBody = (request as FastifyRequest & { rawBody?: Buffer }).rawBody;
      if (!rawBody) {
        return reply.status(400).send({
          error: 'Missing raw body. Ensure @fastify/raw-body is registered.',
        });
      }

      const headers = normalizeHeaders(
        request.headers as Record<string, string | string[] | undefined>,
      );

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
