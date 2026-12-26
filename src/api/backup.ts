import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { withTransaction } from '../db/connection.js';
import { invalidateAuthTokenCache } from '../auth-tokens.js';
import { settingsEvents, getDeliverySettings } from '../delivery/settings.js';
import { applyKafkaReplySettings } from '../delivery/kafka-reply-settings.js';
import { deliveryEvents } from '../delivery/worker.js';
import { computeNextRun, validateCronExpression } from '../cron/scheduler.js';
import { requireWorkspace } from '../workspaces.js';
import { parseEndpointHttpSettings } from '../delivery/http-client.js';
import { MAX_INITIAL_DELAY_MS } from '../delivery/delay.js';
import { parseArtifactName, parseArtifactNotes } from '../artifact-meta.js';
import { attachEndpointToDefaultRouter, attachSourceToDefaultRouter, ensureDefaultRouter } from '../default-router.js';
import { invalidateRouteCache } from '../routing.js';
import { parseTransformFailurePolicy } from '../delivery/transform-failure.js';
import { parseKafkaReplyTopic } from '../delivery/kafka-reply.js';
import { invalidateTransformCache, validateDynamicEndpointUrl } from '../delivery/transform.js';
import { DOMAIN_ID_REGEX } from '../config/schema.js';

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export const backupRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/backup/export?include_pending_events=false&include_secrets=false
  // Exports workspace configuration (sources, endpoints, routers, auth_tokens hashes, settings, cron_jobs).
  // Optionally exports ONLY pending/retrying events — NEVER delivered ('success') events.
  fastify.get('/export', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const query = (request.query ?? {}) as {
      include_pending_events?: string;
      include_secrets?: string;
    };
    const includePending = query.include_pending_events === 'true';
    const includeSecrets = query.include_secrets === 'true';

    const [sourcesRes, endpointsRes, tokensRes, settingsRes, cronRes, routersRes] = await Promise.all([
      db.query(
        `SELECT name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active
         FROM sources WHERE workspace_id = $1 ORDER BY name ASC`,
        [ws.id],
      ),
      db.query(
        `SELECT e.url, e.name, e.notes, e.http_method, e.event_filter, e.headers, e.timeout_ms,
                e.connect_timeout_ms, e.allow_insecure_tls,
                e.max_retries, e.rate_limit_count, e.rate_limit_window_sec,
                e.max_in_flight, e.initial_delay_ms, e.drain_policy, e.batch_size, e.batch_window_ms,
                e.transform_script, e.transform_failure_policy, e.kafka_reply_topic, e.dynamic, e.domain_id, e.event_type, e.active
         FROM endpoints e
         WHERE e.workspace_id = $1
         ORDER BY e.url ASC`,
        [ws.id],
      ),
      db.query(
        `SELECT t.name, t.token_hash, t.token_prefix, t.active, t.expires_at,
                COALESCE(
                  JSON_AGG(s.name ORDER BY s.name ASC) FILTER (WHERE s.name IS NOT NULL),
                  '[]'::json
                ) AS source_names
         FROM auth_tokens t
         LEFT JOIN source_auth_tokens sat ON sat.token_id = t.id
         LEFT JOIN sources s ON s.id = sat.source_id
         WHERE t.workspace_id = $1
         GROUP BY t.id
         ORDER BY t.name ASC`,
        [ws.id],
      ),
      db.query('SELECT key, value FROM settings ORDER BY key ASC'),
      db.query(
        `SELECT name, schedule, target_type, source_name, target_url, method,
                headers, payload, sql_query, enabled
         FROM cron_jobs WHERE workspace_id = $1 ORDER BY name ASC`,
        [ws.id],
      ),
      db.query(
        `SELECT r.name, r.notes, r.event_filter, r.transform_script, r.transform_failure_policy, r.is_default, r.active,
                COALESCE(
                  JSON_AGG(DISTINCT s.name) FILTER (WHERE s.name IS NOT NULL),
                  '[]'::json
                ) AS source_names,
                COALESCE(
                  JSON_AGG(DISTINCT e.url) FILTER (WHERE e.url IS NOT NULL),
                  '[]'::json
                ) AS endpoint_urls
         FROM routers r
         LEFT JOIN router_sources rs ON rs.router_id = r.id
         LEFT JOIN sources s ON s.id = rs.source_id
         LEFT JOIN router_endpoints re ON re.router_id = r.id
         LEFT JOIN endpoints e ON e.id = re.endpoint_id
         WHERE r.workspace_id = $1
         GROUP BY r.id
         ORDER BY r.is_default DESC, r.name ASC`,
        [ws.id],
      ),
    ]);

    let pendingEvents: any[] = [];
    if (includePending) {
      // ONLY events that have at least one pending/retrying delivery (NEVER already-delivered rows)
      const evRes = await db.query(
        `SELECT e.id, s.name AS source_name, e.event_type, e.headers, e.body, e.query,
                e.content_type, e.signature_valid, e.auth_token_valid, e.received_at
         FROM events e
         JOIN sources s ON e.source_id = s.id
         WHERE e.workspace_id = $1
           AND EXISTS (
             SELECT 1 FROM deliveries d
             WHERE d.event_id = e.id AND d.status IN ('pending', 'retrying')
           )
         ORDER BY e.received_at ASC`,
        [ws.id],
      );

      if (evRes.rows.length > 0) {
        const eventIds = evRes.rows.map((r: any) => r.id);
        const delRes = await db.query(
          `SELECT d.id, d.event_id, d.router_id, r.name AS router_name, ep.url AS endpoint_base_url,
                  COALESCE(d.endpoint_url_override, ep.url) AS endpoint_url, d.endpoint_url_override,
                  d.status, d.attempts, d.next_retry_at, d.first_eligible_at, d.last_error, d.created_at
           FROM deliveries d
           JOIN endpoints ep ON d.endpoint_id = ep.id
           LEFT JOIN routers r ON r.id = d.router_id
           WHERE d.event_id = ANY($1::text[])
             AND d.status IN ('pending', 'retrying')
           ORDER BY d.created_at ASC`,
          [eventIds],
        );

        const delByEvent = new Map<string, any[]>();
        for (const d of delRes.rows) {
          const item = {
            id: d.id,
            endpoint_url: d.endpoint_url,
            endpoint_base_url: d.endpoint_base_url,
            endpoint_url_override: d.endpoint_url_override ?? null,
            router_name: d.router_name ?? null,
            status: d.status,
            attempts: d.attempts,
            next_retry_at: toIso(d.next_retry_at),
            first_eligible_at: toIso(d.first_eligible_at),
            last_error: d.last_error ?? null,
            created_at: toIso(d.created_at),
          };
          const list = delByEvent.get(d.event_id);
          if (list) list.push(item);
          else delByEvent.set(d.event_id, [item]);
        }

        pendingEvents = evRes.rows.map((ev: any) => ({
          id: ev.id,
          source_name: ev.source_name,
          event_type: ev.event_type ?? null,
          headers: ev.headers,
          body: ev.body,
          query: ev.query ?? '',
          content_type: ev.content_type ?? null,
          signature_valid: ev.signature_valid ?? null,
          auth_token_valid: ev.auth_token_valid ?? 0,
          received_at: toIso(ev.received_at),
          deliveries: delByEvent.get(ev.id) ?? [],
        }));
      }
    }

    const dateTag = new Date().toISOString().slice(0, 10);
    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="hookrelay-backup-${ws.slug}-${dateTag}.json"`)
      .send({
        format: 'hookrelay-backup',
        version: 1,
        workspace: ws.slug,
        exported_at: new Date().toISOString(),
        includes_pending_events: includePending,
        includes_secrets: includeSecrets,
        sources: sourcesRes.rows.map((r: any) => ({
          name: r.name,
          notes: r.notes ?? null,
          provider: r.provider,
          ...(includeSecrets && r.signing_secret ? { signing_secret: r.signing_secret } : {}),
          rate_limit_count: r.rate_limit_count ?? null,
          rate_limit_window_sec: r.rate_limit_window_sec ?? null,
          allow_get: Number(r.allow_get) === 1,
          active: Number(r.active) === 1,
        })),
        endpoints: endpointsRes.rows.map((ep: any) => ({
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
        })),
        auth_tokens: tokensRes.rows.map((t: any) => ({
          name: t.name,
          token_hash: t.token_hash,
          token_prefix: t.token_prefix,
          active: Number(t.active) === 1,
          expires_at: toIso(t.expires_at),
          source_names: Array.isArray(t.source_names) ? t.source_names : [],
        })),
        settings: settingsRes.rows.map((s: any) => ({ key: s.key, value: s.value })),
        routers: routersRes.rows.map((r: any) => ({
          name: r.name,
          notes: r.notes ?? null,
          event_filter: r.event_filter ? JSON.parse(r.event_filter) : null,
          transform_script: r.transform_script ?? null,
          transform_failure_policy: parseTransformFailurePolicy(r.transform_failure_policy),
          is_default: Number(r.is_default) === 1,
          active: Number(r.active) === 1,
          source_names: Array.isArray(r.source_names) ? r.source_names : [],
          endpoint_urls: Array.isArray(r.endpoint_urls) ? r.endpoint_urls : [],
        })),
        cron_jobs: cronRes.rows.map((c: any) => ({
          name: c.name,
          schedule: c.schedule,
          target_type: c.target_type,
          source_name: c.source_name ?? null,
          target_url: c.target_url ?? null,
          method: c.method ?? 'POST',
          headers: c.headers ? JSON.parse(c.headers) : null,
          payload: c.payload ?? null,
          sql_query: c.sql_query ?? null,
          enabled: Number(c.enabled) === 1,
        })),
        pending_events: pendingEvents,
      });
  });

  // POST /api/backup/import
  // Accepts either `{ backup: <obj>, import_pending_events: boolean }` or raw backup object.
  // NEVER imports delivered ('success') events or deliveries.
  fastify.post('/import', async (request, reply) => {
    const ws = await requireWorkspace(request, reply, db);
    if (!ws) return;
    const rawBody = (request.body ?? {}) as any;
    const backup = rawBody?.backup ?? rawBody;
    const importPendingEvents = Boolean(
      rawBody?.import_pending_events ??
        (request.query as { import_pending_events?: string })?.import_pending_events === 'true',
    );

    if (!backup || typeof backup !== 'object') {
      return reply.status(400).send({ error: 'Invalid backup payload.' });
    }

    const summary = {
      sources: 0,
      endpoints: 0,
      routers: 0,
      auth_tokens: 0,
      settings: 0,
      cron_jobs: 0,
      pending_events_imported: 0,
      pending_deliveries_imported: 0,
      skipped_delivered_deliveries: 0,
      warnings: [] as string[],
    };

    const defaults = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery);

    await withTransaction(async (client) => {
      const sourceByName = new Map<string, string>();

      // Load existing sources in this workspace first
      const existingSources = await client.query<{ id: string; name: string }>(
        'SELECT id, name FROM sources WHERE workspace_id = $1',
        [ws.id],
      );
      for (const s of existingSources.rows) sourceByName.set(s.name, s.id);

      // 1. Sources
      for (const s of Array.isArray(backup.sources) ? backup.sources : []) {
        if (!s?.name) continue;
        const sourceNotes = parseArtifactNotes(s.notes);
        if (!sourceNotes.ok) {
          summary.warnings.push(`Source ${s.name}: ${sourceNotes.error}`);
          continue;
        }
        const existingId = sourceByName.get(s.name);
        if (existingId) {
          await client.query(
            `UPDATE sources
             SET provider = $1,
                 signing_secret = COALESCE($2, signing_secret),
                 rate_limit_count = $3,
                 rate_limit_window_sec = $4,
                 allow_get = $5,
                 active = $6,
                 notes = $7
             WHERE id = $8 AND workspace_id = $9`,
            [
              s.provider || 'generic',
              s.signing_secret ?? null,
              s.rate_limit_count ?? null,
              s.rate_limit_window_sec ?? null,
              s.allow_get ? 1 : 0,
              s.active === false ? 0 : 1,
              sourceNotes.value,
              existingId,
              ws.id,
            ],
          );
        } else {
          const newId = `src_${nanoid(12)}`;
          await client.query(
            `INSERT INTO sources (id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, allow_get, active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              newId,
              ws.id,
              s.name,
              sourceNotes.value,
              s.provider || 'generic',
              s.signing_secret ?? null,
              s.rate_limit_count ?? null,
              s.rate_limit_window_sec ?? null,
              s.allow_get ? 1 : 0,
              s.active === false ? 0 : 1,
            ],
          );
          sourceByName.set(s.name, newId);
        }
        summary.sources++;
      }

      // 2. Endpoints
      const endpointByKey = new Map<string, string>();
      const existingEps = await client.query<{ id: string; url: string }>(
        'SELECT id, url FROM endpoints WHERE workspace_id = $1',
        [ws.id],
      );
      for (const ep of existingEps.rows) {
        endpointByKey.set(ep.url, ep.id);
      }

      for (const ep of Array.isArray(backup.endpoints) ? backup.endpoints : []) {
        if (!ep?.url) continue;
        const key = ep.url;
        const existingId = endpointByKey.get(key);
        const policy =
          ep.drain_policy === undefined || ep.drain_policy === null || ep.drain_policy === ''
            ? 'fifo'
            : ep.drain_policy === 'fifo' || ep.drain_policy === 'lifo' || ep.drain_policy === 'random'
              ? ep.drain_policy
              : null;
        if (!policy) {
          summary.warnings.push(`Endpoint ${ep.url}: drain_policy must be one of: fifo, lifo, random.`);
          continue;
        }
        const initialDelayMs =
          ep.initial_delay_ms === undefined || ep.initial_delay_ms === null || ep.initial_delay_ms === ''
            ? 0
            : Number(ep.initial_delay_ms);
        if (!Number.isInteger(initialDelayMs) || initialDelayMs < 0 || initialDelayMs > MAX_INITIAL_DELAY_MS) {
          summary.warnings.push(
            `Endpoint ${ep.url}: initial_delay_ms must be an integer between 0 and ${MAX_INITIAL_DELAY_MS} (24 hours).`,
          );
          continue;
        }
        const http = parseEndpointHttpSettings(
          {
            timeout_ms: ep.timeout_ms,
            connect_timeout_ms: ep.connect_timeout_ms,
            allow_insecure_tls: ep.allow_insecure_tls,
          },
          { defaultTimeoutMs: defaults.default_timeout },
        );
        if (!http.ok) {
          summary.warnings.push(`Endpoint ${ep.url}: ${http.error}`);
          continue;
        }
        const allowInsecure = http.value.allowInsecureTls ? 1 : 0;
        const endpointName = parseArtifactName(ep.name);
        if (!endpointName.ok) {
          summary.warnings.push(`Endpoint ${ep.url}: ${endpointName.error}`);
          continue;
        }
        const endpointNotes = parseArtifactNotes(ep.notes);
        if (!endpointNotes.ok) {
          summary.warnings.push(`Endpoint ${ep.url}: ${endpointNotes.error}`);
          continue;
        }
        const httpMethod = ep.http_method === 'GET' ? 'GET' : 'POST';
        if (ep.http_method != null && ep.http_method !== '' && ep.http_method !== 'GET' && ep.http_method !== 'POST') {
          summary.warnings.push(`Endpoint ${ep.url}: http_method must be POST or GET.`);
          continue;
        }
        const kafkaReplyTopic = parseKafkaReplyTopic(ep.kafka_reply_topic);
        if (!kafkaReplyTopic.ok) {
          summary.warnings.push(`Endpoint ${ep.url}: ${kafkaReplyTopic.error}`);
          continue;
        }
        if (ep.event_type != null &&
          (typeof ep.event_type !== 'string' || ep.event_type.trim().length > 200)) {
          summary.warnings.push(`Endpoint ${ep.url}: event_type must be a string of at most 200 characters or null.`);
          continue;
        }
        if (ep.domain_id != null &&
          (typeof ep.domain_id !== 'string' || !DOMAIN_ID_REGEX.test(ep.domain_id.trim()))) {
          summary.warnings.push(`Endpoint ${ep.url}: domain_id must be a valid profile ID or null.`);
          continue;
        }
        const domainId = typeof ep.domain_id === 'string' && ep.domain_id.trim()
          ? ep.domain_id.trim().toLowerCase()
          : null;
        if (domainId) {
          const profile = await client.query('SELECT 1 FROM users WHERE domain_id = $1', [domainId]);
          if (!profile.rows[0]) {
            summary.warnings.push(`Endpoint ${ep.url}: domain_id "${domainId}" does not match a user profile.`);
            continue;
          }
        }
        const eventType = typeof ep.event_type === 'string' && ep.event_type.trim() ? ep.event_type.trim() : null;

        if (existingId) {
          await client.query(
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
              httpMethod,
              ep.event_filter ? JSON.stringify(ep.event_filter) : null,
              ep.headers ? JSON.stringify(ep.headers) : null,
              http.value.timeoutMs,
              ep.max_retries ?? defaults.default_max_retries,
              ep.rate_limit_count ?? null,
              ep.rate_limit_window_sec ?? null,
              ep.max_in_flight ?? null,
              initialDelayMs,
              policy,
              ep.batch_size ?? null,
              ep.batch_window_ms ?? null,
              ep.transform_script ?? null,
              parseTransformFailurePolicy(ep.transform_failure_policy),
              ep.active === false ? 0 : 1,
              http.value.connectTimeoutMs,
              allowInsecure,
              endpointName.value,
              endpointNotes.value,
              existingId,
              kafkaReplyTopic.value,
              ep.dynamic === true ? 1 : 0,
              eventType,
              domainId,
            ],
          );
        } else {
          const newId = `ep_${nanoid(12)}`;
          await client.query(
            `INSERT INTO endpoints (
               id, workspace_id, url, name, notes, http_method, event_filter, headers, timeout_ms, max_retries,
               rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms, drain_policy,
               batch_size, batch_window_ms, transform_script, transform_failure_policy, active, connect_timeout_ms, allow_insecure_tls, kafka_reply_topic,
               dynamic, event_type, domain_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)`,
            [
              newId,
              ws.id,
              ep.url,
              endpointName.value,
              endpointNotes.value,
              httpMethod,
              ep.event_filter ? JSON.stringify(ep.event_filter) : null,
              ep.headers ? JSON.stringify(ep.headers) : null,
              http.value.timeoutMs,
              ep.max_retries ?? defaults.default_max_retries,
              ep.rate_limit_count ?? null,
              ep.rate_limit_window_sec ?? null,
              ep.max_in_flight ?? null,
              initialDelayMs,
              policy,
              ep.batch_size ?? null,
              ep.batch_window_ms ?? null,
              ep.transform_script ?? null,
              parseTransformFailurePolicy(ep.transform_failure_policy),
              ep.active === false ? 0 : 1,
              http.value.connectTimeoutMs,
              allowInsecure,
              kafkaReplyTopic.value,
              ep.dynamic === true ? 1 : 0,
              eventType,
              domainId,
            ],
          );
          endpointByKey.set(key, newId);
        }
        summary.endpoints++;
      }

      const defaultRouterId = await ensureDefaultRouter(client, ws.id);
      const routerByName = new Map<string, string>();
      const existingRouters = await client.query<{ id: string; name: string }>(
        'SELECT id, name FROM routers WHERE workspace_id = $1',
        [ws.id],
      );
      for (const r of existingRouters.rows) routerByName.set(r.name, r.id);

      const backupRouters = Array.isArray(backup.routers) ? backup.routers : [];
      if (backupRouters.length > 0) {
        for (const r of backupRouters) {
          if (!r?.name) continue;
          const notes = parseArtifactNotes(r.notes);
          if (!notes.ok) {
            summary.warnings.push(`Router ${r.name}: ${notes.error}`);
            continue;
          }
          const isDefault = Boolean(r.is_default);
          let routerId = isDefault ? defaultRouterId : routerByName.get(r.name);
          if (routerId) {
            await client.query(
              `UPDATE routers
               SET name = $1, notes = $2, event_filter = $3, transform_script = $4, transform_failure_policy = $5, active = $6
               WHERE id = $7 AND workspace_id = $8`,
              [
                r.name,
                notes.value,
                r.event_filter ? JSON.stringify(r.event_filter) : null,
                r.transform_script ?? null,
                parseTransformFailurePolicy(r.transform_failure_policy),
                r.active === false ? 0 : 1,
                routerId,
                ws.id,
              ],
            );
          } else {
            routerId = `rtr_${nanoid(12)}`;
            await client.query(
              `INSERT INTO routers (id, workspace_id, name, notes, event_filter, transform_script, transform_failure_policy, is_default, active)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)`,
              [
                routerId,
                ws.id,
                r.name,
                notes.value,
                r.event_filter ? JSON.stringify(r.event_filter) : null,
                r.transform_script ?? null,
                parseTransformFailurePolicy(r.transform_failure_policy),
                r.active === false ? 0 : 1,
              ],
            );
          }
          routerByName.set(r.name, routerId);
          await client.query('DELETE FROM router_sources WHERE router_id = $1', [routerId]);
          await client.query('DELETE FROM router_endpoints WHERE router_id = $1', [routerId]);
          for (const sourceName of Array.isArray(r.source_names) ? r.source_names : []) {
            const sourceId = sourceByName.get(sourceName);
            if (!sourceId) {
              summary.warnings.push(`Router ${r.name}: missing source "${sourceName}"`);
              continue;
            }
            await client.query(
              'INSERT INTO router_sources (router_id, source_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [routerId, sourceId],
            );
          }
          for (const endpointUrl of Array.isArray(r.endpoint_urls) ? r.endpoint_urls : []) {
            const endpointId = endpointByKey.get(endpointUrl);
            if (!endpointId) {
              summary.warnings.push(`Router ${r.name}: missing endpoint "${endpointUrl}"`);
              continue;
            }
            await client.query(
              'INSERT INTO router_endpoints (router_id, endpoint_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
              [routerId, endpointId],
            );
          }
          summary.routers++;
        }
      } else {
        for (const sourceId of sourceByName.values()) {
          await attachSourceToDefaultRouter(client, ws.id, sourceId);
        }
        for (const endpointId of endpointByKey.values()) {
          await attachEndpointToDefaultRouter(client, ws.id, endpointId);
        }
      }

      // 3. Auth Tokens (hashed only)
      for (const tok of Array.isArray(backup.auth_tokens) ? backup.auth_tokens : []) {
        if (!tok?.name || !tok?.token_hash || !tok?.token_prefix) continue;
        const tokRes = await client.query<{ id: string }>(
          `INSERT INTO auth_tokens (id, workspace_id, name, token_hash, token_prefix, active, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (workspace_id, name) DO UPDATE SET
             token_hash = EXCLUDED.token_hash,
             token_prefix = EXCLUDED.token_prefix,
             active = EXCLUDED.active,
             expires_at = EXCLUDED.expires_at
           RETURNING id`,
          [
            `tok_${nanoid(12)}`,
            ws.id,
            tok.name,
            tok.token_hash,
            tok.token_prefix,
            tok.active === false ? 0 : 1,
            tok.expires_at ?? null,
          ],
        );
        const tokenId = tokRes.rows[0].id;
        await client.query('DELETE FROM source_auth_tokens WHERE token_id = $1', [tokenId]);
        for (const sName of Array.isArray(tok.source_names) ? tok.source_names : []) {
          const sId = sourceByName.get(sName);
          if (sId) {
            await client.query(
              `INSERT INTO source_auth_tokens (source_id, token_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [sId, tokenId],
            );
          }
        }
        summary.auth_tokens++;
      }

      // 4. Settings
      for (const st of Array.isArray(backup.settings) ? backup.settings : []) {
        if (!st?.key || typeof st.value !== 'string') continue;
        await client.query(
          `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [st.key, st.value],
        );
        summary.settings++;
      }

      // 5. Cron Jobs
      for (const job of Array.isArray(backup.cron_jobs) ? backup.cron_jobs : []) {
        if (!job?.name || !job?.schedule) continue;
        if (!validateCronExpression(job.schedule, 1).valid) {
          summary.warnings.push(`Cron job "${job.name}": invalid schedule "${job.schedule}"`);
          continue;
        }
        const nextRun = computeNextRun(job.schedule).toISOString();
        await client.query(
          `INSERT INTO cron_jobs (
             id, workspace_id, name, schedule, target_type, source_name, target_url, method,
             headers, payload, sql_query, enabled, next_run_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (workspace_id, name) DO UPDATE SET
             schedule = EXCLUDED.schedule,
             target_type = EXCLUDED.target_type,
             source_name = EXCLUDED.source_name,
             target_url = EXCLUDED.target_url,
             method = EXCLUDED.method,
             headers = EXCLUDED.headers,
             payload = EXCLUDED.payload,
             sql_query = EXCLUDED.sql_query,
             enabled = EXCLUDED.enabled,
             next_run_at = EXCLUDED.next_run_at,
             updated_at = NOW()`,
          [
            `cron_${nanoid(12)}`,
            ws.id,
            job.name,
            job.schedule,
            job.target_type || 'http',
            job.source_name ?? null,
            job.target_url ?? null,
            job.method || 'POST',
            job.headers ? JSON.stringify(job.headers) : null,
            job.payload ?? null,
            job.sql_query ?? null,
            job.enabled === false ? 0 : 1,
            nextRun,
          ],
        );
        summary.cron_jobs++;
      }

      // 6. Optional PENDING events only — strictly NEVER import delivered ('success') events/rows!
      if (importPendingEvents && Array.isArray(backup.pending_events)) {
        for (const ev of backup.pending_events) {
          const sId = ev?.source_name ? sourceByName.get(ev.source_name) : null;
          if (!ev?.id || !sId) continue;

          const allDels = Array.isArray(ev.deliveries) ? ev.deliveries : [];
          const pendingOnly = allDels.filter(
            (d: any) => d && (d.status === 'pending' || d.status === 'retrying'),
          );
          summary.skipped_delivered_deliveries += allDels.length - pendingOnly.length;

          if (pendingOnly.length === 0) {
            continue;
          }

          await client.query(
            `INSERT INTO events (id, workspace_id, source_id, event_type, headers, body, query, content_type, signature_valid, auth_token_valid, received_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, NOW()))
             ON CONFLICT (id) DO NOTHING`,
            [
              ev.id,
              ws.id,
              sId,
              ev.event_type ?? null,
              typeof ev.headers === 'string' ? ev.headers : JSON.stringify(ev.headers ?? {}),
              typeof ev.body === 'string' ? ev.body : JSON.stringify(ev.body ?? {}),
              typeof ev.query === 'string' ? ev.query : '',
              ev.content_type ?? null,
              ev.signature_valid ?? null,
              ev.auth_token_valid ?? 0,
              ev.received_at ?? null,
            ],
          );
          summary.pending_events_imported++;

          for (const d of pendingOnly) {
            const epId = endpointByKey.get(d.endpoint_base_url ?? d.endpoint_url);
            if (!epId) continue;
            const routerId = (d.router_name && routerByName.get(d.router_name)) || defaultRouterId;

            let endpointUrlOverride: string | null = null;
            if (d.endpoint_url_override != null) {
              if (typeof d.endpoint_url_override !== 'string') {
                summary.warnings.push(`Delivery ${d.id ?? '(unknown)'}: endpoint_url_override must be a string or null.`);
                continue;
              }
              try {
                endpointUrlOverride = validateDynamicEndpointUrl(d.endpoint_url_override.trim());
              } catch (err) {
                summary.warnings.push(`Delivery ${d.id ?? '(unknown)'}: invalid endpoint_url_override (${(err as Error).message}).`);
                continue;
              }
            }

            const ins = await client.query(
              `INSERT INTO deliveries (id, event_id, router_id, endpoint_id, status, attempts, next_retry_at, first_eligible_at, last_error, endpoint_url_override, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, $10, COALESCE($11::timestamptz, NOW()))
               ON CONFLICT (id) DO NOTHING`,
              [
                d.id || `del_${nanoid(12)}`,
                ev.id,
                routerId,
                epId,
                d.status,
                d.attempts ?? 0,
                d.next_retry_at ?? null,
                d.first_eligible_at ?? null,
                d.last_error ?? null,
                endpointUrlOverride,
                d.created_at ?? null,
              ],
            );
            summary.pending_deliveries_imported += ins.rowCount ?? 0;
          }
        }

        if (summary.pending_deliveries_imported > 0) {
          await client.query("SELECT pg_notify('hookrelay_queue_wake', 'backup-restore')");
        }
      }
    });

    invalidateAuthTokenCache();
    await invalidateRouteCache(ws.id);
    invalidateTransformCache();
    if (summary.settings > 0) {
      const next = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery).catch(() => null);
      if (next) settingsEvents.emit('settings:updated', next);
      await db.query("SELECT pg_notify('hookrelay_settings_updated', 'delivery')").catch(() => {});
      await db.query("SELECT pg_notify('hookrelay_kafka_reply', 'backup-restore')").catch(() => {});
      await applyKafkaReplySettings(db).catch(() => {});
    }
    if (summary.pending_deliveries_imported > 0) {
      deliveryEvents.emit('queue:wake');
    }

    return { success: true, ...summary };
  });
};
