import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import { getPool, withTransaction } from '../db/connection.js';
import { getProvider } from '../providers/registry.js';
import { normalizeHeaders, parseBodyEventType, matchesEventFilter } from './parser.js';
import type { Source, Endpoint } from '../types/index.js';
import { broadcastSSE } from '../api/sse.js';
import { deliveryEvents } from '../delivery/worker.js';
import { metrics } from '../metrics.js';

interface WebhookParams {
  source: string;
}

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

      const db = getPool();
      const sourceRes = await db.query<Source>(
        'SELECT * FROM sources WHERE name = $1 AND active = 1',
        [sourceName],
      );
      const source = sourceRes.rows[0];
      if (!source) {
        return reply.status(404).send({
          error: `Unknown webhook source "${sourceName}".`,
        });
      }

      if (source.rate_limit_count && source.rate_limit_window_sec && fastify.rateLimiter) {
        const limitResult = await fastify.rateLimiter.consume(
          `source:${source.id}`,
          source.rate_limit_count,
          source.rate_limit_window_sec,
        );
        if (!limitResult.allowed) {
          metrics.recordEventRateLimited(sourceName);
          const retryAfterSec = Math.max(1, Math.ceil(limitResult.retryAfterMs / 1000));
          reply.header('Retry-After', String(retryAfterSec));
          return reply.status(429).send({
            error: `Rate limit exceeded for source "${sourceName}" (${source.rate_limit_count} per ${source.rate_limit_window_sec}s).`,
            retry_after_ms: limitResult.retryAfterMs,
          });
        }
      }

      const headers = normalizeHeaders(
        request.headers as Record<string, string | string[] | undefined>,
      );

      const { parsed: parsedBody } = parseBodyEventType(rawBody);

      let signatureValid: boolean | null = null;
      if (source.signing_secret) {
        try {
          const provider = getProvider(source.provider);
          signatureValid = provider.verify(source.signing_secret, headers, rawBody);
          if (!signatureValid) {
            metrics.recordEventInvalidSignature(sourceName);
            return reply.status(401).send({ error: 'Invalid webhook signature.' });
          }
        } catch (err) {
          fastify.log.error(err, `Provider verification error for source "${sourceName}"`);
          return reply.status(500).send({ error: 'Signature verification failed.' });
        }
      }

      let eventType: string | null = null;
      try {
        const provider = getProvider(source.provider);
        eventType = provider.extractEventType(headers, parsedBody ?? rawBody.toString('utf8'));
      } catch {
        // Optional
      }

      const eventId = nanoid();
      const contentType = headers['content-type'] ?? null;
      const deliveryIds: string[] = [];

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO events (id, source_id, event_type, headers, body, content_type, signature_valid)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            eventId,
            source.id,
            eventType,
            JSON.stringify(headers),
            rawBody.toString('utf8'),
            contentType,
            signatureValid === null ? null : signatureValid ? 1 : 0,
          ],
        );

        const epRes = await client.query<Endpoint>(
          'SELECT * FROM endpoints WHERE (source_id = $1 OR source_id IS NULL) AND active = 1',
          [source.id],
        );

        for (const endpoint of epRes.rows) {
          let filterPatterns: string[] | null = null;
          if (endpoint.event_filter) {
            try {
              filterPatterns = JSON.parse(endpoint.event_filter) as string[];
            } catch {
              // Ignore malformed filter JSON
            }
          }
          if (!matchesEventFilter(eventType, filterPatterns)) continue;

          const deliveryId = nanoid();
          await client.query(
            `INSERT INTO deliveries (id, event_id, endpoint_id, status)
             VALUES ($1, $2, $3, 'pending')`,
            [deliveryId, eventId, endpoint.id],
          );
          deliveryIds.push(deliveryId);
        }

        if (deliveryIds.length > 0) {
          await client.query("SELECT pg_notify('hookdash_queue_wake', $1)", [eventId]);
        }
      });

      metrics.recordEventReceived(sourceName);
      if (deliveryIds.length > 0) {
        deliveryEvents.emit('queue:wake');
      }

      broadcastSSE('event:new', {
        id: eventId,
        source_id: source.id,
        source_name: source.name,
        source_provider: source.provider,
        event_type: eventType,
        delivery_count: deliveryIds.length,
        received_at: new Date().toISOString(),
      });

      return reply.status(202).send({
        event_id: eventId,
        event_type: eventType,
        deliveries: deliveryIds.length,
      });
    },
  );
}
