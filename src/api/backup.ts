import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { withTransaction } from '../db/connection.js';
import { invalidateAuthTokenCache } from '../auth-tokens.js';
import { settingsEvents, getDeliverySettings } from '../delivery/settings.js';
import { deliveryEvents } from '../delivery/worker.js';
import { computeNextRun, validateCronExpression } from '../cron/scheduler.js';
import { requireWorkspace } from '../workspaces.js';
import { parseEndpointHttpSettings } from '../delivery/http-client.js';
import { MAX_INITIAL_DELAY_MS } from '../delivery/delay.js';
import { parseArtifactName, parseArtifactNotes } from '../artifact-meta.js';

function toIso(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export const backupRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/backup/export?include_pending_events=false&include_secrets=false
  // Exports workspace configuration (sources, endpoints, auth_tokens hashes, settings, cron_jobs).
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

    const [sourcesRes, endpointsRes, tokensRes, settingsRes, cronRes] = await Promise.all([
      db.query(
        `SELECT name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active
         FROM sources WHERE workspace_id = $1 ORDER BY name ASC`,
        [ws.id],
      ),
      db.query(
        `SELECT e.url, e.name, e.notes, s.name AS source_name, e.event_filter, e.headers, e.timeout_ms,
                e.connect_timeout_ms, e.allow_insecure_tls,
                e.max_retries, e.rate_limit_count, e.rate_limit_window_sec,
                e.max_in_flight, e.initial_delay_ms, e.drain_policy, e.batch_size, e.batch_window_ms,
                e.transform_script, e.active
         FROM endpoints e
         LEFT JOIN sources s ON e.source_id = s.id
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
    ]);

    let pendingEvents: any[] = [];
    if (includePending) {
      // ONLY events that have at least one pending/retrying delivery (NEVER already-delivered rows)
      const evRes = await db.query(
        `SELECT e.id, s.name AS source_name, e.event_type, e.headers, e.body,
                e.content_type, e.signature_valid, e.received_at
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
          `SELECT d.id, d.event_id, ep.url AS endpoint_url, s.name AS endpoint_source_name,
                  d.status, d.attempts, d.next_retry_at, d.first_eligible_at, d.last_error, d.created_at
           FROM deliveries d
           JOIN endpoints ep ON d.endpoint_id = ep.id
           LEFT JOIN sources s ON ep.source_id = s.id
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
            endpoint_source_name: d.endpoint_source_name ?? null,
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
          content_type: ev.content_type ?? null,
          signature_valid: ev.signature_valid ?? null,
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
          active: Number(r.active) === 1,
        })),
        endpoints: endpointsRes.rows.map((ep: any) => ({
          url: ep.url,
          name: ep.name ?? null,
          notes: ep.notes ?? null,
          source_name: ep.source_name ?? null,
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
                 active = $5,
                 notes = $6
             WHERE id = $7 AND workspace_id = $8`,
            [
              s.provider || 'generic',
              s.signing_secret ?? null,
              s.rate_limit_count ?? null,
              s.rate_limit_window_sec ?? null,
              s.active === false ? 0 : 1,
              sourceNotes.value,
              existingId,
              ws.id,
            ],
          );
        } else {
          const newId = `src_${nanoid(12)}`;
          await client.query(
            `INSERT INTO sources (id, workspace_id, name, notes, provider, signing_secret, rate_limit_count, rate_limit_window_sec, active)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              newId,
              ws.id,
              s.name,
              sourceNotes.value,
              s.provider || 'generic',
              s.signing_secret ?? null,
              s.rate_limit_count ?? null,
              s.rate_limit_window_sec ?? null,
              s.active === false ? 0 : 1,
            ],
          );
          sourceByName.set(s.name, newId);
        }
        summary.sources++;
      }

      // 2. Endpoints
      const endpointByKey = new Map<string, string>();
      const existingEps = await client.query<{ id: string; url: string; source_id: string | null }>(
        'SELECT id, url, source_id FROM endpoints WHERE workspace_id = $1',
        [ws.id],
      );
      for (const ep of existingEps.rows) {
        endpointByKey.set(`${ep.source_id ?? ''}::${ep.url}`, ep.id);
      }

      for (const ep of Array.isArray(backup.endpoints) ? backup.endpoints : []) {
        if (!ep?.url) continue;
        const resolvedSourceId = ep.source_name ? (sourceByName.get(ep.source_name) ?? null) : null;
        if (ep.source_name && !resolvedSourceId) {
          summary.warnings.push(`Endpoint ${ep.url}: missing source "${ep.source_name}"`);
          continue;
        }
        const key = `${resolvedSourceId ?? ''}::${ep.url}`;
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

        if (existingId) {
          await client.query(
            `UPDATE endpoints
             SET event_filter = $1, headers = $2, timeout_ms = $3, max_retries = $4,
                 rate_limit_count = $5, rate_limit_window_sec = $6, max_in_flight = $7,
                 initial_delay_ms = $8, drain_policy = $9, batch_size = $10, batch_window_ms = $11,
                 transform_script = $12, active = $13,
                 connect_timeout_ms = $14, allow_insecure_tls = $15,
                 name = $16, notes = $17
             WHERE id = $18`,
            [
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
              ep.active === false ? 0 : 1,
              http.value.connectTimeoutMs,
              allowInsecure,
              endpointName.value,
              endpointNotes.value,
              existingId,
            ],
          );
        } else {
          const newId = `ep_${nanoid(12)}`;
          await client.query(
            `INSERT INTO endpoints (
               id, workspace_id, url, name, notes, source_id, event_filter, headers, timeout_ms, max_retries,
               rate_limit_count, rate_limit_window_sec, max_in_flight, initial_delay_ms, drain_policy,
               batch_size, batch_window_ms, transform_script, active, connect_timeout_ms, allow_insecure_tls
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
            [
              newId,
              ws.id,
              ep.url,
              endpointName.value,
              endpointNotes.value,
              resolvedSourceId,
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
              ep.active === false ? 0 : 1,
              http.value.connectTimeoutMs,
              allowInsecure,
            ],
          );
          endpointByKey.set(key, newId);
        }
        summary.endpoints++;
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
            `INSERT INTO events (id, workspace_id, source_id, event_type, headers, body, content_type, signature_valid, received_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, NOW()))
             ON CONFLICT (id) DO NOTHING`,
            [
              ev.id,
              ws.id,
              sId,
              ev.event_type ?? null,
              typeof ev.headers === 'string' ? ev.headers : JSON.stringify(ev.headers ?? {}),
              typeof ev.body === 'string' ? ev.body : JSON.stringify(ev.body ?? {}),
              ev.content_type ?? null,
              ev.signature_valid ?? null,
              ev.received_at ?? null,
            ],
          );
          summary.pending_events_imported++;

          for (const d of pendingOnly) {
            const epSourceId = d.endpoint_source_name ? (sourceByName.get(d.endpoint_source_name) ?? null) : null;
            const epId =
              endpointByKey.get(`${epSourceId ?? ''}::${d.endpoint_url}`) ??
              endpointByKey.get(`::${d.endpoint_url}`);
            if (!epId) continue;

            const ins = await client.query(
              `INSERT INTO deliveries (id, event_id, endpoint_id, status, attempts, next_retry_at, first_eligible_at, last_error, created_at)
               VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8, COALESCE($9::timestamptz, NOW()))
               ON CONFLICT (id) DO NOTHING`,
              [
                d.id || `del_${nanoid(12)}`,
                ev.id,
                epId,
                d.status,
                d.attempts ?? 0,
                d.next_retry_at ?? null,
                d.first_eligible_at ?? null,
                d.last_error ?? null,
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
    if (summary.settings > 0) {
      const next = await getDeliverySettings(db, fastify.hookrelayConfig?.delivery).catch(() => null);
      if (next) settingsEvents.emit('settings:updated', next);
      await db.query("SELECT pg_notify('hookrelay_settings_updated', 'delivery')").catch(() => {});
    }
    if (summary.pending_deliveries_imported > 0) {
      deliveryEvents.emit('queue:wake');
    }

    return { success: true, ...summary };
  });
};
