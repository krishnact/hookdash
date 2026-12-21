import { createHmac } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { Source } from '../types/index.js';
import { requireWorkspace } from '../workspaces.js';

export function buildProviderSignatureHeader(
  provider: string,
  secret: string,
  rawBody: string,
): { header: string; value: string } {
  switch (provider) {
    case 'stripe': {
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
      return { header: 'stripe-signature', value: `t=${ts},v1=${sig}` };
    }
    case 'github': {
      const sig = createHmac('sha256', secret).update(rawBody).digest('hex');
      return { header: 'x-hub-signature-256', value: `sha256=${sig}` };
    }
    case 'twilio': {
      const sig = createHmac('sha1', secret).update(rawBody).digest('base64');
      return { header: 'x-twilio-signature', value: sig };
    }
    case 'shopify': {
      const sig = createHmac('sha256', secret).update(rawBody).digest('base64');
      return { header: 'x-shopify-hmac-sha256', value: sig };
    }
    default: {
      const sig = createHmac('sha256', secret).update(rawBody).digest('hex');
      return { header: 'x-webhook-signature', value: sig };
    }
  }
}

export const playgroundRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.post('/send', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const body = (request.body ?? {}) as {
      source?: string;
      payload?: unknown;
      event_type?: string;
      headers?: Record<string, string>;
      auto_sign?: boolean;
    };

    if (!body.source || typeof body.source !== 'string') {
      return reply.status(400).send({ error: 'source is required' });
    }

    const res = await db.query<Source>(
      'SELECT * FROM sources WHERE workspace_id = $1 AND name = $2',
      [ws.id, body.source],
    );
    const source = res.rows[0];
    if (!source) {
      return reply.status(404).send({ error: `Source "${body.source}" not found in workspace "${ws.slug}".` });
    }

    const rawBody =
      typeof body.payload === 'string'
        ? body.payload
        : JSON.stringify(body.payload ?? { event: 'playground.test', data: { hello: 'world' } });

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-hookrelay-playground': 'true',
    };

    if (body.headers && typeof body.headers === 'object') {
      for (const [k, v] of Object.entries(body.headers)) {
        if (v !== undefined && v !== null) {
          headers[k.toLowerCase()] = String(v);
        }
      }
    }

    if (body.event_type && body.event_type.trim()) {
      const eventType = body.event_type.trim();
      if (source.provider === 'github' && !headers['x-github-event']) {
        headers['x-github-event'] = eventType;
      } else if (source.provider === 'shopify' && !headers['x-shopify-topic']) {
        headers['x-shopify-topic'] = eventType;
      }
    }

    let signedWithHeader: string | null = null;
    if (body.auto_sign !== false && source.signing_secret) {
      const sig = buildProviderSignatureHeader(source.provider, source.signing_secret, rawBody);
      headers[sig.header] = sig.value;
      signedWithHeader = sig.header;
    }

    const injected = await fastify.inject({
      method: 'POST',
      url: `/webhook/${encodeURIComponent(ws.slug)}/${encodeURIComponent(source.name)}`,
      headers,
      payload: rawBody,
    });

    let parsedResponse: unknown = injected.body;
    try {
      parsedResponse = JSON.parse(injected.body);
    } catch {
      // Keep raw string
    }

    return {
      status_code: injected.statusCode,
      ok: injected.statusCode >= 200 && injected.statusCode < 300,
      signed_with_header: signedWithHeader,
      provider: source.provider,
      headers_sent: headers,
      response: parsedResponse,
    };
  });
};
