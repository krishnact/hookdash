import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { getDeliverySettings } from '../delivery/settings.js';
import { applyTransform, invalidateTransformScript, validateTransformScript } from '../delivery/transform.js';
import { buildDeliveryContext, renderHeadersTemplate } from '../delivery/templates.js';
import { MAX_INITIAL_DELAY_MS } from '../delivery/delay.js';
import { deliverHttp, parseEndpointHttpSettings } from '../delivery/http-client.js';
import { parseArtifactName, parseArtifactNotes } from '../artifact-meta.js';
import { attachEndpointToDefaultRouter, type Queryable } from '../default-router.js';
import { DOMAIN_ID_REGEX } from '../config/schema.js';
import { invalidateRouteCache } from '../routing.js';

function parseInitialDelayMs(
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 0 };
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 0 || val > MAX_INITIAL_DELAY_MS) {
    return { ok: false, error: `initial_delay_ms must be an integer between 0 and ${MAX_INITIAL_DELAY_MS} (24 hours).` };
  }
  return { ok: true, value: val };
}

function parseHttpMethod(
  raw: unknown,
): { ok: true; value: 'POST' | 'GET' } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 'POST' };
  const normalized = String(raw).trim().toUpperCase();
  if (normalized === 'POST' || normalized === 'GET') {
    return { ok: true, value: normalized };
  }
  return { ok: false, error: 'http_method must be POST or GET.' };
}

function parseRateLimit(
  rawCount: unknown,
  rawWindow: unknown,
): { ok: true; count: number | null; windowSec: number | null } | { ok: false; error: string } {
  const hasCount = rawCount !== undefined && rawCount !== null && rawCount !== '';
  const hasWindow = rawWindow !== undefined && rawWindow !== null && rawWindow !== '';

  if (!hasCount && !hasWindow) return { ok: true, count: null, windowSec: null };
  if (hasCount !== hasWindow) {
    return { ok: false, error: 'Both rate_limit_count and rate_limit_window_sec must be provided together (or both omitted/null).' };
  }

  const count = Number(rawCount);
  const windowSec = Number(rawWindow);
  if (!Number.isInteger(count) || count < 1 || count > 100000) {
    return { ok: false, error: 'rate_limit_count must be an integer between 1 and 100000.' };
  }
  if (!Number.isInteger(windowSec) || windowSec < 1 || windowSec > 86400) {
    return { ok: false, error: 'rate_limit_window_sec must be an integer between 1 and 86400.' };
  }
  return { ok: true, count, windowSec };
}

function parseBatchConfig(
  rawSize: unknown,
  rawWindowMs: unknown,
): { ok: true; size: number | null; windowMs: number | null } | { ok: false; error: string } {
  const hasSize = rawSize !== undefined && rawSize !== null && rawSize !== '';
  const hasWindow = rawWindowMs !== undefined && rawWindowMs !== null && rawWindowMs !== '';

  if (!hasSize && !hasWindow) return { ok: true, size: null, windowMs: null };
  if (hasSize !== hasWindow) {
    return { ok: false, error: 'Both batch_size and batch_window_ms must be provided together (or both omitted/null).' };
  }

  const size = Number(rawSize);
  const windowMs = Number(rawWindowMs);
  if (!Number.isInteger(size) || size < 2 || size > 500) {
    return { ok: false, error: 'batch_size must be an integer between 2 and 500.' };
  }
  if (!Number.isInteger(windowMs) || windowMs < 100 || windowMs > 300000) {
    return { ok: false, error: 'batch_window_ms must be an integer between 100 and 300000.' };
  }
  return { ok: true, size, windowMs };
}

import { DRAIN_POLICIES } from '../config/schema.js';
import type { DrainPolicy } from '../types/index.js';
import {
  isArtifactLocked,
  LOCKED_HTTP_STATUS,
  parseUnlockRequest,
  serializeLockFields,
} from '../artifact-lock.js';
import { requireWorkspace } from '../workspaces.js';
import { parseTransformFailurePolicy, reprocessTransformFailed } from '../delivery/transform-failure.js';
import { deliveryEvents } from '../delivery/worker.js';
import { parseKafkaReplyTopic } from '../delivery/kafka-reply.js';
import { toIsoTimestamp } from '../timestamps.js';

function parseDrainPolicy(
  raw: unknown,
): { ok: true; value: DrainPolicy } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 'fifo' };
  const normalized = String(raw).trim().toLowerCase();
  if ((DRAIN_POLICIES as readonly string[]).includes(normalized)) {
    return { ok: true, value: normalized as DrainPolicy };
  }
  return { ok: false, error: 'drain_policy must be one of: fifo, lifo, random.' };
}

function parseMaxInFlight(
  raw: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 1 || val > 500) {
    return { ok: false, error: 'max_in_flight must be an integer between 1 and 500 (or null to use global default).' };
  }
  return { ok: true, value: val };
}

function parseDomainId(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string' || raw.trim().length > 64 || !DOMAIN_ID_REGEX.test(raw.trim())) {
    return { ok: false, error: 'domain_id must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (max 64 characters).' };
  }
  return { ok: true, value: raw.trim().toLowerCase() };
}

function parseEndpointEventType(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string' || raw.trim().length > 200) {
    return { ok: false, error: 'event_type must be a string of at most 200 characters or null.' };
  }
  return { ok: true, value: raw.trim() || null };
}

export interface PortableImportResult {
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
}

export function serializePortableEndpoint(ep: any) {
  return {
    url: ep.url,
    name: ep.name ?? null,
    notes: ep.notes ?? null,
    http_method: ep.http_method === 'GET' ? 'GET' : 'POST',
    event_filter: ep.event_filter ? JSON.parse(ep.event_filter) : null,
    headers: ep.headers ? JSON.parse(ep.headers) : null,
    timeout_ms: ep.timeout_ms,
    connect_timeout_ms: Number(ep.connect_timeout_ms),
    allow_insecure_tls: Number(ep.allow_insecure_tls) === 1,
    max_retries: ep.max_retries,
    rate_limit_count: ep.rate_limit_count ?? null,
    rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
    max_in_flight: ep.max_in_flight ?? null,
    initial_delay_ms: Number(ep.initial_delay_ms),
    drain_policy: ep.drain_policy,
    batch_size: ep.batch_size ?? null,
    batch_window_ms: ep.batch_window_ms ?? null,
    transform_script: ep.transform_script ?? null,
    transform_failure_policy: parseTransformFailurePolicy(ep.transform_failure_policy),
    kafka_reply_topic: ep.kafka_reply_topic ?? null,
    dynamic: Number(ep.dynamic) === 1,
    domain_id: ep.domain_id ?? null,
    event_type: ep.event_type ?? null,
    active: Number(ep.active) === 1,
  };
}

export async function importPortableEndpoints(
  db: Queryable,
  workspaceId: string,
  list: unknown[],
  defaults: { default_timeout: number; default_max_retries: number },
): Promise<PortableImportResult> {
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i] as any;
    if (item && item.dynamic !== undefined && typeof item.dynamic !== 'boolean') {
      skipped++;
      errors.push(`Endpoint #${i + 1}: dynamic must be a boolean.`);
      continue;
    }
    const parsedDomainId = parseDomainId(item?.domain_id);
    if (!parsedDomainId.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${parsedDomainId.error}`);
      continue;
    }
    const parsedEventType = parseEndpointEventType(item?.event_type);
    if (!parsedEventType.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${parsedEventType.error}`);
      continue;
    }
    if (!item || typeof item.url !== 'string' || !item.url.trim()) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: url is required.`);
      continue;
    }

    const rateLimit = parseRateLimit(item.rate_limit_count, item.rate_limit_window_sec);
    if (!rateLimit.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${rateLimit.error}`);
      continue;
    }
    const maxInFlight = parseMaxInFlight(item.max_in_flight);
    if (!maxInFlight.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${maxInFlight.error}`);
      continue;
    }
    const drainPolicy = parseDrainPolicy(item.drain_policy);
    if (!drainPolicy.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${drainPolicy.error}`);
      continue;
    }
    const httpMethod = parseHttpMethod(item.http_method);
    if (!httpMethod.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${httpMethod.error}`);
      continue;
    }
    const initialDelay = parseInitialDelayMs(item.initial_delay_ms);
    if (!initialDelay.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${initialDelay.error}`);
      continue;
    }
    const batch = parseBatchConfig(item.batch_size, item.batch_window_ms);
    if (!batch.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${batch.error}`);
      continue;
    }
    const kafkaReplyTopic = parseKafkaReplyTopic(item.kafka_reply_topic);
    if (!kafkaReplyTopic.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${kafkaReplyTopic.error}`);
      continue;
    }
    if (typeof item.transform_script === 'string' && item.transform_script.trim()) {
      const syntaxErr = validateTransformScript(item.transform_script);
      if (syntaxErr) {
        skipped++;
        errors.push(`Endpoint #${i + 1}: ${syntaxErr}`);
        continue;
      }
    }

    const existing = await db.query<{
      id: string;
      locked: number;
      unlocked_until: Date | string | null;
      transform_script: string | null;
    }>(
      'SELECT id, locked, unlocked_until, transform_script FROM endpoints WHERE workspace_id = $1 AND url = $2',
      [workspaceId, item.url.trim()],
    );
    const domainId = parsedDomainId.value;
    if (domainId) {
      const profile = await db.query('SELECT 1 FROM users WHERE domain_id = $1', [domainId]);
      if (!profile.rows[0]) {
        skipped++;
        errors.push(`Endpoint #${i + 1}: domain_id "${domainId}" does not match a user profile.`);
        continue;
      }
    }

    if (existing.rows[0] && isArtifactLocked(existing.rows[0])) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: endpoint "${item.url.trim()}" is locked; temporarily unlock it first.`);
      continue;
    }

    const eventFilter = item.event_filter ? JSON.stringify(item.event_filter) : null;
    const customHeaders = item.headers ? JSON.stringify(item.headers) : null;
    const transformScript =
      typeof item.transform_script === 'string' && item.transform_script.trim()
        ? item.transform_script
        : null;
    const activeInt = item.active === false ? 0 : 1;
    const http = parseEndpointHttpSettings(
      {
        timeout_ms: item.timeout_ms,
        connect_timeout_ms: item.connect_timeout_ms,
        allow_insecure_tls: item.allow_insecure_tls,
      },
      { defaultTimeoutMs: defaults.default_timeout },
    );
    if (!http.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${http.error}`);
      continue;
    }
    const allowInsecure = http.value.allowInsecureTls ? 1 : 0;
    const endpointName = parseArtifactName(item.name);
    if (!endpointName.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${endpointName.error}`);
      continue;
    }
    const endpointNotes = parseArtifactNotes(item.notes);
    if (!endpointNotes.ok) {
      skipped++;
      errors.push(`Endpoint #${i + 1}: ${endpointNotes.error}`);
      continue;
    }

    if (existing.rows[0]) {
      await db.query(
        `UPDATE endpoints
         SET http_method = $1, event_filter = $2, headers = $3, timeout_ms = $4, max_retries = $5,
             rate_limit_count = $6, rate_limit_window_sec = $7, max_in_flight = $8,
             initial_delay_ms = $9, drain_policy = $10, batch_size = $11, batch_window_ms = $12,
             transform_script = $13, transform_failure_policy = $14, active = $15,
             connect_timeout_ms = $16, allow_insecure_tls = $17,
             name = $18, notes = $19, kafka_reply_topic = $21, dynamic = $22,
             event_type = $23, domain_id = $24
         WHERE id = $20`,
        [
          httpMethod.value,
          eventFilter,
          customHeaders,
          http.value.timeoutMs,
          item.max_retries ?? defaults.default_max_retries,
          rateLimit.count,
          rateLimit.windowSec,
          maxInFlight.value,
          initialDelay.value,
          drainPolicy.value,
          batch.size,
          batch.windowMs,
          transformScript,
          parseTransformFailurePolicy(item.transform_failure_policy),
          activeInt,
          http.value.connectTimeoutMs,
          allowInsecure,
          endpointName.value,
          endpointNotes.value,
          existing.rows[0].id,
          kafkaReplyTopic.value,
          item.dynamic === true ? 1 : 0,
          parsedEventType.value,
          domainId,
        ],
      );
      invalidateTransformScript(existing.rows[0].transform_script);
      invalidateTransformScript(transformScript);
      updated++;
    } else {
      const endpointId = `ep_${nanoid(12)}`;
      await db.query(
        `INSERT INTO endpoints (
           id, workspace_id, url, name, notes, http_method, event_filter, headers, timeout_ms, max_retries,
           rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms, drain_policy,
           batch_size, batch_window_ms, transform_script, transform_failure_policy, active, connect_timeout_ms, allow_insecure_tls, kafka_reply_topic,
           dynamic, event_type, domain_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)`,
        [
          endpointId,
          workspaceId,
          item.url.trim(),
          endpointName.value,
          endpointNotes.value,
          httpMethod.value,
          eventFilter,
          customHeaders,
          http.value.timeoutMs,
          item.max_retries ?? defaults.default_max_retries,
          rateLimit.count,
          rateLimit.windowSec,
          maxInFlight.value,
          initialDelay.value,
          drainPolicy.value,
          batch.size,
          batch.windowMs,
          transformScript,
          parseTransformFailurePolicy(item.transform_failure_policy),
          activeInt,
          http.value.connectTimeoutMs,
          allowInsecure,
          kafkaReplyTopic.value,
          item.dynamic === true ? 1 : 0,
          parsedEventType.value,
          domainId,
        ],
      );
      await attachEndpointToDefaultRouter(db, workspaceId, endpointId);
      invalidateTransformScript(transformScript);
      created++;
    }
  }

  return { created, updated, skipped, errors };
}

function serializeEndpoint(ep: any) {
  return {
    ...ep,
    name: ep.name ?? null,
    notes: ep.notes ?? null,
    http_method: ep.http_method === 'GET' ? 'GET' : 'POST',
    event_filter: ep.event_filter ? JSON.parse(ep.event_filter) : null,
    headers: ep.headers ? JSON.parse(ep.headers) : null,
    rate_limit_count: ep.rate_limit_count ?? null,
    rate_limit_window_sec: ep.rate_limit_window_sec ?? null,
    max_in_flight: ep.max_in_flight ?? null,
    initial_delay_ms: Number(ep.initial_delay_ms),
    connect_timeout_ms: Number(ep.connect_timeout_ms),
    allow_insecure_tls: Number(ep.allow_insecure_tls) === 1,
    drain_policy: ep.drain_policy as DrainPolicy,
    batch_size: ep.batch_size ?? null,
    batch_window_ms: ep.batch_window_ms ?? null,
    transform_script: ep.transform_script ?? null,
    transform_failure_policy: parseTransformFailurePolicy(ep.transform_failure_policy),
    kafka_reply_topic: ep.kafka_reply_topic ?? null,
    dynamic: Number(ep.dynamic) === 1,
    domain_id: ep.domain_id ?? null,
    event_type: ep.event_type ?? null,
    ...serializeLockFields(ep),
    created_at: toIsoTimestamp(ep.created_at) ?? String(ep.created_at),
    circuit_last_failure_at:
      toIsoTimestamp(ep.circuit_last_failure_at),
  };
}

export const endpointRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/endpoints
  fastify.get('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const res = await db.query(
      `SELECT e.*
       FROM endpoints e
       WHERE e.workspace_id = $1
       ORDER BY e.created_at DESC`,
      [ws.id],
    );
    return res.rows.map(serializeEndpoint);
  });

  // GET /api/endpoints/export — download portable endpoints JSON
  fastify.get('/export', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const res = await db.query(
      `SELECT e.*
       FROM endpoints e
       WHERE e.workspace_id = $1
       ORDER BY e.url ASC`,
      [ws.id],
    );
    const endpoints = res.rows.map((ep: any) => serializePortableEndpoint(ep));

    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="hookrelay-endpoints-${ws.slug}-${dateTag}.json"`)
      .send({
        format: 'hookrelay-endpoints',
        version: 1,
        workspace: ws.slug,
        exported_at: new Date().toISOString(),
        endpoints,
      });
  });

  // POST /api/endpoints/import — idempotent upsert by (workspace_id, url)
  fastify.post('/import', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const raw = request.body as any;
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.endpoints)
        ? raw.endpoints
        : [];
    if (list.length === 0) {
      return reply.status(400).send({ error: 'No endpoints found in import payload. Expected { endpoints: [...] }.' });
    }

    const defaults = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery);
    const result = await importPortableEndpoints(db, ws.id, list, defaults);
    if (result.created > 0 || result.updated > 0) {
      await invalidateRouteCache(ws.id);
    }
    return { success: true, ...result };
  });

  // POST /api/endpoints/transform/preview
  fastify.post('/transform/preview', async (request, reply) => {
    const body = (request.body ?? {}) as {
      script?: string;
      payload?: unknown;
      headers?: Record<string, string>;
      query?: string;
      custom_headers?: Record<string, string>;
      event_type?: string | null;
      source_name?: string;
      source?: Partial<{ id: string | null; name: string; provider: string }>;
      endpoint?: Partial<{ id: string; url: string; drain_policy: string; batch_size: number | null; batch_window_ms: number | null }>;
      router?: Partial<{ id: string | null; name: string; endpoints?: Array<{ id: string; name: string | null; url: string }> }>;
      workspace?: Partial<{ id: string; slug: string }>;
      event_id?: string;
      received_at?: string | null;
      signature_valid?: boolean | number | null;
    };

    if (!body.script || typeof body.script !== 'string' || !body.script.trim()) {
      return reply.status(400).send({ error: 'script is required' });
    }

    const validationError = validateTransformScript(body.script);
    if (validationError) {
      return reply.status(400).send({ error: validationError });
    }

    const rawBody =
      typeof body.payload === 'string'
        ? body.payload
        : JSON.stringify(body.payload ?? { event: 'test.event', data: { amount: 4200 } });
    const incomingHeaders =
      body.headers && typeof body.headers === 'object' ? body.headers : { 'content-type': 'application/json' };
    const ctx = buildDeliveryContext({
      source: { name: body.source_name ?? body.source?.name ?? 'sample', provider: body.source?.provider ?? 'generic', id: body.source?.id ?? null },
      endpoint: body.endpoint,
      router: body.router ?? { id: null, name: 'default' },
      workspace: body.workspace,
      requestHeaders: incomingHeaders,
      rawBody,
      query: typeof body.query === 'string' ? body.query : '',
      eventType: body.event_type ?? 'test.event',
      eventId: body.event_id || 'evt_preview',
      deliveryId: 'del_preview',
      receivedAt: body.received_at ?? new Date().toISOString(),
      signatureValid: body.signature_valid ?? null,
    });
    const resolvedCustom = renderHeadersTemplate(body.custom_headers, ctx);
    const mergedHeaders = { ...incomingHeaders, ...resolvedCustom };

    try {
      const result = applyTransform(body.script, {
        body: rawBody,
        headers: mergedHeaders,
        query: typeof body.query === 'string' ? body.query : '',
        eventType: body.event_type ?? 'test.event',
        sourceName: body.source_name ?? body.source?.name ?? 'sample',
        context: { ...ctx, headers: mergedHeaders },
      });
      return {
        success: true,
        body: result.body,
        headers: result.headers,
        query: result.query,
        dropped: result.dropped,
        drop_reason: result.dropReason ?? null,
        decisions: result.decisions,
        duration_ms: result.durationMs,
      };
    } catch (err) {
      return reply.status(400).send({ success: false, error: (err as Error).message });
    }
  });

  // POST /api/endpoints
  fastify.post('/', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const body = (request.body ?? {}) as any;
    if (!body.url) {
      return reply.status(400).send({ error: 'url is required' });
    }
    if (body.dynamic !== undefined && typeof body.dynamic !== 'boolean') {
      return reply.status(400).send({ error: 'dynamic must be a boolean.' });
    }
    const caller = request.authUser;
    const callerDomainId = caller?.organization_domain_id ?? caller?.domain_id ?? null;
    const hasExplicitDomainId = 'domain_id' in body && body.domain_id !== undefined && body.domain_id !== null && body.domain_id !== '';
    const parsedDomainId = hasExplicitDomainId
      ? parseDomainId(body.domain_id)
      : { ok: true as const, value: callerDomainId };
    if (!parsedDomainId.ok) return reply.status(400).send({ error: parsedDomainId.error });
    if (
      caller &&
      !caller.is_site_admin_org &&
      hasExplicitDomainId &&
      parsedDomainId.value !== callerDomainId
    ) {
      return reply.status(403).send({ error: 'You can only assign your organization\'s domain ID to an endpoint.' });
    }
    const parsedEventType = parseEndpointEventType(body.event_type);
    if (!parsedEventType.ok) return reply.status(400).send({ error: parsedEventType.error });
    if (parsedDomainId.value && caller?.is_site_admin_org) {
      const profile = await db.query(
        'SELECT 1 FROM organizations WHERE LOWER(domain_id) = $1 UNION ALL SELECT 1 FROM users WHERE domain_id = $1 LIMIT 1',
        [parsedDomainId.value],
      );
      if (!profile.rows[0]) {
        return reply.status(400).send({ error: `Domain ID "${parsedDomainId.value}" does not match an organization.` });
      }
    }
    const rateLimit = parseRateLimit(body.rate_limit_count, body.rate_limit_window_sec);
    if (!rateLimit.ok) return reply.status(400).send({ error: rateLimit.error });

    const maxInFlight = parseMaxInFlight(body.max_in_flight);
    if (!maxInFlight.ok) return reply.status(400).send({ error: maxInFlight.error });

    const drainPolicy = parseDrainPolicy(body.drain_policy);
    if (!drainPolicy.ok) return reply.status(400).send({ error: drainPolicy.error });

    const httpMethod = parseHttpMethod(body.http_method);
    if (!httpMethod.ok) return reply.status(400).send({ error: httpMethod.error });

    const initialDelay = parseInitialDelayMs(body.initial_delay_ms);
    if (!initialDelay.ok) return reply.status(400).send({ error: initialDelay.error });

    const batch = parseBatchConfig(body.batch_size, body.batch_window_ms);
    if (!batch.ok) return reply.status(400).send({ error: batch.error });

    const kafkaReplyTopic = parseKafkaReplyTopic(body.kafka_reply_topic);
    if (!kafkaReplyTopic.ok) return reply.status(400).send({ error: kafkaReplyTopic.error });

    const transformScript =
      typeof body.transform_script === 'string' && body.transform_script.trim().length > 0
        ? body.transform_script
        : null;
    if (transformScript) {
      const syntaxError = validateTransformScript(transformScript);
      if (syntaxError) return reply.status(400).send({ error: syntaxError });
    }

    const id = `ep_${nanoid(12)}`;
    const eventFilter = body.event_filter ? JSON.stringify(body.event_filter) : null;
    const customHeaders = body.headers ? JSON.stringify(body.headers) : null;
    const defaults = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery);
    const http = parseEndpointHttpSettings(
      {
        timeout_ms: body.timeout_ms,
        connect_timeout_ms: body.connect_timeout_ms,
        allow_insecure_tls: body.allow_insecure_tls,
      },
      { defaultTimeoutMs: defaults.default_timeout },
    );
    if (!http.ok) return reply.status(400).send({ error: http.error });

    const endpointName = parseArtifactName(body.name);
    if (!endpointName.ok) return reply.status(400).send({ error: endpointName.error });
    const endpointNotes = parseArtifactNotes(body.notes);
    if (!endpointNotes.ok) return reply.status(400).send({ error: endpointNotes.error });

    try {
      await db.query(
        `INSERT INTO endpoints (
           id, organization_id, workspace_id, url, name, notes, http_method, event_filter, headers, timeout_ms, max_retries,
           rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms, drain_policy, batch_size, batch_window_ms, transform_script, transform_failure_policy, active,
           connect_timeout_ms, allow_insecure_tls, kafka_reply_topic, dynamic, event_type, domain_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)`,
        [
          id,
          ws.organization_id,
          ws.id,
          body.url,
          endpointName.value,
          endpointNotes.value,
          httpMethod.value,
          eventFilter,
          customHeaders,
          http.value.timeoutMs,
          body.max_retries ?? defaults.default_max_retries,
          rateLimit.count,
          rateLimit.windowSec,
          maxInFlight.value,
          initialDelay.value,
          drainPolicy.value,
          batch.size,
          batch.windowMs,
          transformScript,
          parseTransformFailurePolicy(body.transform_failure_policy),
          body.active !== undefined ? (body.active ? 1 : 0) : 1,
          http.value.connectTimeoutMs,
          http.value.allowInsecureTls ? 1 : 0,
          kafkaReplyTopic.value,
          body.dynamic === true ? 1 : 0,
          parsedEventType.value,
          parsedDomainId.value,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.status(409).send({ error: `An endpoint with URL "${body.url}" already exists.` });
      }
      throw err;
    }
    invalidateTransformScript(transformScript);

    await attachEndpointToDefaultRouter(db, ws.id, id);
    const created = await db.query('SELECT * FROM endpoints WHERE id = $1', [id]);
    return serializeEndpoint(created.rows[0]);
  });

  // PUT /api/endpoints/:id
  fastify.put('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as any;

    const existingRes = await db.query(
      'SELECT * FROM endpoints WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Endpoint "${existing.url}" is locked. An admin must temporarily unlock it before making changes.`,
      });
    }

    let nextRateLimitCount: number | null = existing.rate_limit_count ?? null;
    let nextRateLimitWindow: number | null = existing.rate_limit_window_sec ?? null;
    if ('rate_limit_count' in body || 'rate_limit_window_sec' in body) {
      const rateLimit = parseRateLimit(body.rate_limit_count, body.rate_limit_window_sec);
      if (!rateLimit.ok) return reply.status(400).send({ error: rateLimit.error });
      nextRateLimitCount = rateLimit.count;
      nextRateLimitWindow = rateLimit.windowSec;
    }

    let nextMaxInFlight: number | null = existing.max_in_flight ?? null;
    if ('max_in_flight' in body) {
      const parsedMax = parseMaxInFlight(body.max_in_flight);
      if (!parsedMax.ok) return reply.status(400).send({ error: parsedMax.error });
      nextMaxInFlight = parsedMax.value;
    }

    let nextDrainPolicy: DrainPolicy = existing.drain_policy as DrainPolicy;
    if ('drain_policy' in body) {
      const parsedPolicy = parseDrainPolicy(body.drain_policy);
      if (!parsedPolicy.ok) return reply.status(400).send({ error: parsedPolicy.error });
      nextDrainPolicy = parsedPolicy.value;
    }

    let nextBatchSize: number | null = existing.batch_size ?? null;
    let nextBatchWindowMs: number | null = existing.batch_window_ms ?? null;
    if ('batch_size' in body || 'batch_window_ms' in body) {
      const batch = parseBatchConfig(body.batch_size, body.batch_window_ms);
      if (!batch.ok) return reply.status(400).send({ error: batch.error });
      nextBatchSize = batch.size;
      nextBatchWindowMs = batch.windowMs;
    }

    let nextTransformScript: string | null = existing.transform_script ?? null;
    if ('transform_script' in body) {
      if (typeof body.transform_script === 'string' && body.transform_script.trim().length > 0) {
        const syntaxError = validateTransformScript(body.transform_script);
        if (syntaxError) return reply.status(400).send({ error: syntaxError });
        nextTransformScript = body.transform_script;
      } else {
        nextTransformScript = null;
      }
    }
    const nextFailurePolicy =
      'transform_failure_policy' in body
        ? parseTransformFailurePolicy(body.transform_failure_policy)
        : parseTransformFailurePolicy(existing.transform_failure_policy);

    const nextUrl = body.url !== undefined ? body.url : existing.url;
    let nextHttpMethod: 'POST' | 'GET' = existing.http_method === 'GET' ? 'GET' : 'POST';
    if ('http_method' in body) {
      const parsedMethod = parseHttpMethod(body.http_method);
      if (!parsedMethod.ok) return reply.status(400).send({ error: parsedMethod.error });
      nextHttpMethod = parsedMethod.value;
    }
    const nextEventFilter =
      'event_filter' in body ? (body.event_filter ? JSON.stringify(body.event_filter) : null) : existing.event_filter;
    const nextHeaders =
      'headers' in body ? (body.headers ? JSON.stringify(body.headers) : null) : existing.headers;
    const http = parseEndpointHttpSettings(
      {
        timeout_ms: 'timeout_ms' in body ? body.timeout_ms : existing.timeout_ms,
        connect_timeout_ms: 'connect_timeout_ms' in body ? body.connect_timeout_ms : existing.connect_timeout_ms,
        allow_insecure_tls: 'allow_insecure_tls' in body ? body.allow_insecure_tls : existing.allow_insecure_tls,
      },
      { defaultTimeoutMs: Number(existing.timeout_ms) || 30000 },
    );
    if (!http.ok) return reply.status(400).send({ error: http.error });
    const nextMaxRetries = body.max_retries !== undefined ? body.max_retries : existing.max_retries;
    const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

    let nextName: string | null = existing.name ?? null;
    if ('name' in body) {
      const parsedName = parseArtifactName(body.name);
      if (!parsedName.ok) return reply.status(400).send({ error: parsedName.error });
      nextName = parsedName.value;
    }
    let nextNotes: string | null = existing.notes ?? null;
    if ('notes' in body) {
      const parsedNotes = parseArtifactNotes(body.notes);
      if (!parsedNotes.ok) return reply.status(400).send({ error: parsedNotes.error });
      nextNotes = parsedNotes.value;
    }

    // Snapshotted onto new deliveries as first_eligible_at. Does not rewrite queued rows.
    let nextInitialDelayMs = Number(existing.initial_delay_ms);
    if ('initial_delay_ms' in body) {
      const parsedDelay = parseInitialDelayMs(body.initial_delay_ms);
      if (!parsedDelay.ok) return reply.status(400).send({ error: parsedDelay.error });
      nextInitialDelayMs = parsedDelay.value;
    }

    let nextKafkaReplyTopic: string | null = existing.kafka_reply_topic ?? null;
    if ('kafka_reply_topic' in body) {
      const parsedTopic = parseKafkaReplyTopic(body.kafka_reply_topic);
      if (!parsedTopic.ok) return reply.status(400).send({ error: parsedTopic.error });
      nextKafkaReplyTopic = parsedTopic.value;
    }
    if ('dynamic' in body && typeof body.dynamic !== 'boolean') {
      return reply.status(400).send({ error: 'dynamic must be a boolean.' });
    }
    const nextDynamic = 'dynamic' in body ? (body.dynamic ? 1 : 0) : Number(existing.dynamic) === 1 ? 1 : 0;
    const caller = request.authUser;
    const callerDomainId = caller?.organization_domain_id ?? caller?.domain_id ?? null;
    const parsedDomainId = 'domain_id' in body ? parseDomainId(body.domain_id) : { ok: true as const, value: existing.domain_id ?? null };
    if (!parsedDomainId.ok) return reply.status(400).send({ error: parsedDomainId.error });
    if (
      caller &&
      !caller.is_site_admin_org &&
      'domain_id' in body &&
      parsedDomainId.value !== (existing.domain_id ?? null) &&
      parsedDomainId.value !== callerDomainId
    ) {
      return reply.status(403).send({ error: 'You cannot change an endpoint to another organization\'s domain ID.' });
    }
    const parsedEventType = 'event_type' in body
      ? parseEndpointEventType(body.event_type)
      : { ok: true as const, value: existing.event_type ?? null };
    if (!parsedEventType.ok) return reply.status(400).send({ error: parsedEventType.error });
    if (parsedDomainId.value && caller?.is_site_admin_org) {
      const profile = await db.query(
        'SELECT 1 FROM organizations WHERE LOWER(domain_id) = $1 UNION ALL SELECT 1 FROM users WHERE domain_id = $1 LIMIT 1',
        [parsedDomainId.value],
      );
      if (!profile.rows[0]) {
        return reply.status(400).send({ error: `Domain ID "${parsedDomainId.value}" does not match an organization.` });
      }
    }

    await db.query(
      `UPDATE endpoints
       SET url = $1, http_method = $2, event_filter = $3, headers = $4,
           timeout_ms = $5, max_retries = $6, rate_limit_count = $7,
           rate_limit_window_sec = $8, max_in_flight = $9, initial_delay_ms = $10, drain_policy = $11, batch_size = $12, batch_window_ms = $13,
           transform_script = $14, transform_failure_policy = $15, active = $16, connect_timeout_ms = $17, allow_insecure_tls = $18,
           name = $19, notes = $20, kafka_reply_topic = $22, dynamic = $23,
           event_type = $24, domain_id = $25
       WHERE id = $21`,
      [
        nextUrl, nextHttpMethod, nextEventFilter, nextHeaders,
        http.value.timeoutMs, nextMaxRetries, nextRateLimitCount,
        nextRateLimitWindow, nextMaxInFlight, nextInitialDelayMs, nextDrainPolicy, nextBatchSize, nextBatchWindowMs,
        nextTransformScript, nextFailurePolicy, nextActive, http.value.connectTimeoutMs, http.value.allowInsecureTls ? 1 : 0,
        nextName, nextNotes, id, nextKafkaReplyTopic, nextDynamic,
        parsedEventType.value, parsedDomainId.value,
      ],
    );
    invalidateTransformScript(existing.transform_script);
    invalidateTransformScript(nextTransformScript);
    await invalidateRouteCache(ws.id);

    const updated = await db.query('SELECT * FROM endpoints WHERE id = $1', [id]);
    return serializeEndpoint(updated.rows[0]);
  });

  // DELETE /api/endpoints/:id
  fastify.delete('/:id', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existingRes = await db.query(
      'SELECT id, url, locked, unlocked_until, transform_script FROM endpoints WHERE id = $1 AND workspace_id = $2',
      [id, ws.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }
    if (isArtifactLocked(existing)) {
      return reply.status(LOCKED_HTTP_STATUS).send({
        error: `Endpoint "${existing.url}" is locked. An admin must temporarily unlock it before deleting.`,
      });
    }
    await db.query('DELETE FROM endpoints WHERE id = $1', [id]);
    invalidateTransformScript(existing.transform_script);
    await invalidateRouteCache(ws.id);
    return { success: true };
  });

  fastify.post('/:id/reprocess-transform-failed', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const existing = await db.query('SELECT id FROM endpoints WHERE id = $1 AND workspace_id = $2', [id, ws.id]);
    if (!existing.rows[0]) return reply.status(404).send({ error: 'Endpoint not found' });
    const result = await reprocessTransformFailed(db, { workspaceId: ws.id, endpointId: id });
    if (result.requeued > 0) {
      await db.query("SELECT pg_notify('hookrelay_queue_wake', $1)", [id]);
      deliveryEvents.emit('queue:wake');
      await fastify.forceWakeWorker?.().catch(() => {});
    }
    return { success: true, ...result };
  });

  // POST /api/endpoints/:id/lock (admin only)
  fastify.post('/:id/lock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const actor = request.authUser?.username ?? 'admin';
    const res = await db.query(
      `UPDATE endpoints
       SET locked = 1, unlocked_until = NULL, locked_by = $1, locked_at = NOW()
       WHERE id = $2 AND workspace_id = $3
       RETURNING id`,
      [actor, id, ws.id],
    );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }
    const updated = await db.query(
      `SELECT e.* FROM endpoints e WHERE e.id = $1`,
      [id],
    );
    return serializeEndpoint(updated.rows[0]);
  });

  // POST /api/endpoints/:id/unlock (admin only — defaults to 4-hour temporary unlock)
  fastify.post('/:id/unlock', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const parsed = parseUnlockRequest(request.body);
    if (!parsed.ok) {
      return reply.status(400).send({ error: parsed.error });
    }
    const res = parsed.permanent
      ? await db.query(
          `UPDATE endpoints
           SET locked = 0, unlocked_until = NULL, locked_by = NULL, locked_at = NULL
           WHERE id = $1 AND workspace_id = $2
           RETURNING id`,
          [id, ws.id],
        )
      : await db.query(
          `UPDATE endpoints
           SET locked = 1, unlocked_until = $1::timestamptz
           WHERE id = $2 AND workspace_id = $3
           RETURNING id`,
          [parsed.unlockedUntil, id, ws.id],
        );
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }
    const updated = await db.query(
      `SELECT e.* FROM endpoints e WHERE e.id = $1`,
      [id],
    );
    return serializeEndpoint(updated.rows[0]);
  });

  // POST /api/endpoints/:id/test
  fastify.post('/:id/test', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const { id } = request.params as { id: string };
    const res = await db.query(
      `SELECT e.id, e.url, e.http_method, e.drain_policy, e.batch_size, e.batch_window_ms, e.headers,
              e.timeout_ms, e.connect_timeout_ms, e.allow_insecure_tls
       FROM endpoints e
       WHERE e.id = $1 AND e.workspace_id = $2`,
      [id, ws.id],
    );
    const ep = res.rows[0];
    if (!ep) {
      return reply.status(404).send({ error: 'Endpoint not found' });
    }

    const httpMethod = ep.http_method === 'GET' ? 'GET' : 'POST';
    const rawCustomHeaders = ep.headers ? JSON.parse(ep.headers) : {};
    const http = parseEndpointHttpSettings(
      {
        timeout_ms: ep.timeout_ms,
        connect_timeout_ms: ep.connect_timeout_ms,
        allow_insecure_tls: ep.allow_insecure_tls,
      },
      { defaultTimeoutMs: ep.timeout_ms },
    );
    if (!http.ok) return reply.status(500).send({ error: http.error });
    const insecureFlag = http.value.allowInsecureTls ? '-k ' : '';

    const testPayload = {
      event: 'hookrelay.test',
      timestamp: new Date().toISOString(),
      test: true,
      message: 'This is a test webhook from hookrelay dashboard',
    };
    const bodyStr = JSON.stringify(testPayload);
    const baseHeaders: Record<string, string> = {
      ...(httpMethod === 'GET' ? {} : { 'content-type': 'application/json' }),
      'x-hookrelay-test': 'true',
    };
    const testCtx = buildDeliveryContext({
      source: { id: null, name: 'test', provider: 'generic' },
      endpoint: {
        id: ep.id,
        url: ep.url,
        drain_policy: ep.drain_policy,
        batch_size: ep.batch_size ?? null,
        batch_window_ms: ep.batch_window_ms ?? null,
      },
      workspace: { id: ws.id, slug: ws.slug },
      requestHeaders: baseHeaders,
      rawBody: bodyStr,
      eventId: 'evt_test',
      eventType: 'hookrelay.test',
      deliveryId: 'del_test',
      receivedAt: testPayload.timestamp,
    });
    const customHeaders = renderHeadersTemplate(rawCustomHeaders, testCtx);
    const requestHeaders: Record<string, string> = {
      ...baseHeaders,
      ...customHeaders,
    };

    const escapeSingle = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const targetUrl: string = ep.url;
    let curl: string;
    if (httpMethod === 'GET') {
      delete requestHeaders['content-type'];
      delete requestHeaders['content-length'];
      curl = [
        `curl -i ${insecureFlag}-X GET ${escapeSingle(targetUrl)}`,
        ...Object.entries(requestHeaders).map(([k, v]) => `  -H ${escapeSingle(`${k}: ${v}`)}`),
      ].join(' \\\n');
    } else {
      curl = [
        `curl -i ${insecureFlag}-X POST ${escapeSingle(targetUrl)}`,
        ...Object.entries(requestHeaders).map(([k, v]) => `  -H ${escapeSingle(`${k}: ${v}`)}`),
        `  -d ${escapeSingle(bodyStr)}`,
      ].join(' \\\n');
    }

    try {
      const response = await deliverHttp({
        url: targetUrl,
        method: httpMethod,
        headers: requestHeaders,
        body: httpMethod === 'GET' ? undefined : bodyStr,
        timeoutMs: http.value.timeoutMs,
        connectTimeoutMs: http.value.connectTimeoutMs,
        allowInsecureTls: http.value.allowInsecureTls,
      });
      return {
        success: response.statusCode >= 200 && response.statusCode < 300,
        status_code: response.statusCode,
        response: response.body.substring(0, 1000),
        curl,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err.message || 'Network error',
        curl,
      };
    }
  });
};
