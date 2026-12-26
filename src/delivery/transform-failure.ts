import type { Pool, PoolClient } from 'pg';
import { applyTransform, resolveDynamicEndpointUrl, type TransformDecisions } from './transform.js';
import { buildDeliveryContext } from './templates.js';
import {
  buildEventRegistry,
  deliveryExcludedByDecisions,
  filterRoutesByDecisions,
} from './router-dispatch.js';
import { runRoutingHook } from './routing-hooks.js';
import type { TransformFailurePolicy } from '../types/index.js';
import { computeDecisionEligibleAt, type RouteMatch } from '../routing.js';

type Queryable = Pool | PoolClient;

export function parseTransformFailurePolicy(raw: unknown): TransformFailurePolicy {
  return raw === 'passthrough' ? 'passthrough' : 'park';
}

export interface ReprocessTransformFailedInput {
  workspaceId: string;
  routerId?: string;
  endpointId?: string;
  eventIds?: string[];
}

export interface ReprocessTransformFailedResult {
  matched: number;
  requeued: number;
  still_failed: number;
  dropped: number;
}

interface ParkedDeliveryRow {
  id: string;
  event_id: string;
  router_id: string;
  endpoint_id: string;
  created_at: string | Date;
  first_eligible_at: string | Date | null;
  transform_failed_stage: string | null;
  last_error: string | null;
  router_transformed_body: string | null;
  router_name: string;
  router_transform_script: string | null;
  router_transform_failure_policy: string | null;
  endpoint_name: string | null;
  endpoint_url: string;
  endpoint_dynamic: number;
  endpoint_transform_failure_policy: string | null;
  initial_delay_ms: number;
  event_body: string;
  event_headers: string;
  event_query: string;
  event_type: string | null;
  event_received_at: string | Date | null;
  event_content_type: string | null;
  event_signature_valid: number | null;
  event_auth_token_valid: number;
  source_id: string;
  source_name: string;
  source_provider: string | null;
  workspace_id: string;
  workspace_slug: string;
}

function parseHeaders(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value !== undefined && value !== null) out[key] = String(value);
    }
    return out;
  } catch {
    return {};
  }
}

function isRouterStage(row: ParkedDeliveryRow): boolean {
  if (row.transform_failed_stage === 'router') return true;
  if (row.transform_failed_stage === 'endpoint') return false;
  return Boolean(row.last_error?.startsWith('router transform error:'));
}

async function markPending(
  db: Queryable,
  deliveryId: string,
  extras: {
    lastError?: string | null;
            transformedBody?: string | null;
    transformedHeaders?: Record<string, string> | null;
    transformedQuery?: string | null;
    firstEligibleAt?: string | null;
    endpointUrlOverride?: string | null;
  } = {},
): Promise<void> {
  await db.query(
    `UPDATE deliveries
     SET status = 'pending',
         next_retry_at = NULL,
         locked_by = NULL,
         locked_at = NULL,
         lock_token = NULL,
         completed_at = NULL,
         last_error = $2,
         transform_failed_stage = NULL,
         router_transformed_body = COALESCE($3, router_transformed_body),
         router_transformed_headers = COALESCE($4, router_transformed_headers),
         router_transformed_query = COALESCE($5, router_transformed_query),
         first_eligible_at = COALESCE($6::timestamptz, first_eligible_at),
         endpoint_url_override = COALESCE($7, endpoint_url_override)
     WHERE id = $1`,
    [
      deliveryId,
      extras.lastError ?? null,
      extras.transformedBody ?? null,
      extras.transformedHeaders ? JSON.stringify(extras.transformedHeaders) : null,
      extras.transformedQuery ?? null,
      extras.firstEligibleAt ?? null,
      extras.endpointUrlOverride ?? null,
    ],
  );
}

async function markDead(db: Queryable, deliveryId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE deliveries
     SET status = 'dead',
         next_retry_at = NULL,
         locked_by = NULL,
         locked_at = NULL,
         lock_token = NULL,
         completed_at = NOW(),
         last_error = $2,
         transform_failed_stage = NULL
     WHERE id = $1`,
    [deliveryId, reason],
  );
}

async function markParked(
  db: Queryable,
  deliveryId: string,
  stage: 'router' | 'endpoint',
  error: string,
): Promise<void> {
  await db.query(
    `UPDATE deliveries
     SET status = 'transform_failed',
         next_retry_at = NULL,
         locked_by = NULL,
         locked_at = NULL,
         lock_token = NULL,
         completed_at = NULL,
         last_error = $2,
         transform_failed_stage = $3
     WHERE id = $1`,
    [deliveryId, error, stage],
  );
}

export async function reprocessTransformFailed(
  db: Queryable,
  input: ReprocessTransformFailedInput,
): Promise<ReprocessTransformFailedResult> {
  const params: unknown[] = [input.workspaceId];
  const conds = [`e.workspace_id = $1`, `d.status = 'transform_failed'`];
  if (input.routerId) {
    params.push(input.routerId);
    conds.push(`d.router_id = $${params.length}`);
  }
  if (input.endpointId) {
    params.push(input.endpointId);
    conds.push(`d.endpoint_id = $${params.length}`);
  }
  if (input.eventIds?.length) {
    params.push(input.eventIds);
    conds.push(`d.event_id = ANY($${params.length}::text[])`);
  }

  const res = await db.query<ParkedDeliveryRow>(
    `SELECT d.id, d.event_id, d.router_id, d.endpoint_id, d.created_at, d.first_eligible_at,
            d.transform_failed_stage, d.last_error, d.router_transformed_body,
            r.name AS router_name, r.transform_script AS router_transform_script,
            r.transform_failure_policy AS router_transform_failure_policy,
            ep.name AS endpoint_name, ep.url AS endpoint_url, ep.dynamic AS endpoint_dynamic,
            ep.transform_failure_policy AS endpoint_transform_failure_policy,
            ep.initial_delay_ms,
            e.body AS event_body, e.headers AS event_headers, e.query AS event_query, e.event_type,
            e.received_at AS event_received_at, e.content_type AS event_content_type,
            e.signature_valid AS event_signature_valid, e.auth_token_valid AS event_auth_token_valid, e.source_id,
            s.name AS source_name, s.provider AS source_provider,
            COALESCE(w.id, 'ws_default') AS workspace_id,
            COALESCE(w.slug, 'default') AS workspace_slug
     FROM deliveries d
     JOIN events e ON e.id = d.event_id
     JOIN sources s ON s.id = e.source_id
     JOIN routers r ON r.id = d.router_id
     JOIN endpoints ep ON ep.id = d.endpoint_id
     LEFT JOIN workspaces w ON w.id = e.workspace_id
     WHERE ${conds.join(' AND ')}
     ORDER BY e.received_at ASC, d.created_at ASC`,
    params,
  );

  const result: ReprocessTransformFailedResult = {
    matched: res.rows.length,
    requeued: 0,
    still_failed: 0,
    dropped: 0,
  };

  const groups = new Map<string, ParkedDeliveryRow[]>();
  for (const row of res.rows) {
    const key = `${row.event_id}:${row.router_id}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  for (const rows of groups.values()) {
    const routerRows = rows.filter(isRouterStage);
    const endpointRows = rows.filter((row) => !isRouterStage(row));
    for (const row of endpointRows) {
      await markPending(db, row.id);
      result.requeued += 1;
    }
    if (routerRows.length === 0) continue;

    const first = routerRows[0];

    const initialHeaders = parseHeaders(first.event_headers);
    const policy = parseTransformFailurePolicy(first.router_transform_failure_policy);
    let transformedBody = first.event_body;
    let transformedHeaders = { ...initialHeaders };
    let transformedQuery = first.event_query ?? '';
    let eventType = first.event_type;
    let decisions: TransformDecisions = { drop: false };
    let transformError: string | null = null;
    let hookSelectedIds: Set<string> | null = null;
    let processingStage = 'pre-routing hook';

    const routes: RouteMatch[] = routerRows.map((row) => ({
      router_id: row.router_id,
      router_name: row.router_name,
      router_event_filter: null,
      router_transform_script: row.router_transform_script,
      router_transform_failure_policy: parseTransformFailurePolicy(row.router_transform_failure_policy),
      endpoint_id: row.endpoint_id,
      endpoint_name: row.endpoint_name,
      endpoint_url: row.endpoint_url,
      endpoint_dynamic: row.endpoint_dynamic,
      endpoint_event_filter: null,
      initial_delay_ms: row.initial_delay_ms,
    }));
    const endpoints = routerRows.map((row) => ({
      id: row.endpoint_id,
      name: row.endpoint_name,
      url: row.endpoint_url,
      dynamic: Number(row.endpoint_dynamic) === 1,
    }));
    const buildContext = (
      body: string,
      headers: Record<string, string>,
      query: string,
      currentEventType: string | null,
    ) =>
      buildDeliveryContext({
        source: {
          id: first.source_id,
          name: first.source_name,
          provider: first.source_provider ?? 'generic',
        },
        router: { id: first.router_id, name: first.router_name, endpoints },
        workspace: { id: first.workspace_id, slug: first.workspace_slug },
        requestHeaders: headers,
        rawBody: body,
        query,
        contentType: first.event_content_type,
        receivedAt: first.event_received_at,
        signatureValid: first.event_signature_valid,
        eventId: first.event_id,
        eventType: currentEventType,
      });
    const platform = Object.freeze({ eventRegistry: buildEventRegistry(routes) });

    try {
      const preHook = await runRoutingHook('pre-routing', first.router_name, {
        body: transformedBody,
        headers: transformedHeaders,
        query: transformedQuery,
        eventType,
        sourceName: first.source_name,
        context: buildContext(transformedBody, transformedHeaders, transformedQuery, eventType),
        platform,
      });
      if (preHook) {
        transformedBody = preHook.body;
        transformedHeaders = preHook.headers;
        transformedQuery = preHook.query;
        eventType = preHook.eventType;
        if (preHook.endpointIds !== undefined) {
          hookSelectedIds = new Set(preHook.endpointIds);
        }
      }

      if (first.router_transform_script && first.router_transform_script.trim()) {
        processingStage = 'router transform';
        const transformed = applyTransform(first.router_transform_script, {
          body: transformedBody,
          headers: transformedHeaders,
          query: transformedQuery,
          eventType,
          sourceName: first.source_name,
          context: buildContext(transformedBody, transformedHeaders, transformedQuery, eventType),
        });
        decisions = transformed.decisions;
        for (const endpointId of Object.keys(decisions.endpoint_urls ?? {})) {
          const row = routerRows.find((item) => item.endpoint_id === endpointId);
          if (!row) throw new Error(`Transform returned an unknown endpoint id "${endpointId}".`);
          resolveDynamicEndpointUrl(
            decisions,
            endpointId,
            Number(row.endpoint_dynamic) === 1,
            Number(first.event_signature_valid) === 1 || Number(first.event_auth_token_valid) === 1,
          );
        }
        transformedBody = transformed.body;
        transformedHeaders = transformed.headers;
        transformedQuery = transformed.query;
        if (transformed.dropped) {
          decisions = { ...decisions, drop: true, reason: transformed.dropReason ?? decisions.reason };
        }
      }

      processingStage = 'post-routing hook';
      const postHook = await runRoutingHook('post-routing', first.router_name, {
        body: transformedBody,
        headers: transformedHeaders,
        query: transformedQuery,
        eventType,
        sourceName: first.source_name,
        context: buildContext(transformedBody, transformedHeaders, transformedQuery, eventType),
        platform,
      });
      if (postHook) {
        transformedBody = postHook.body;
        transformedHeaders = postHook.headers;
        transformedQuery = postHook.query;
        eventType = postHook.eventType;
      }
    } catch (err) {
      transformError = `${processingStage} error: ${(err as Error).message}`;
    }

    if (transformError) {
      if (policy === 'passthrough') {
        for (const row of routerRows) {
          await markPending(db, row.id, {
            transformedBody: first.event_body,
            transformedHeaders: initialHeaders,
            transformedQuery: first.event_query ?? '',
          });
          result.requeued += 1;
        }
      } else {
        for (const row of routerRows) {
          await markParked(db, row.id, 'router', transformError);
          result.still_failed += 1;
        }
      }
      continue;
    }

    const activeRoutes = hookSelectedIds
      ? routes.filter((route) => hookSelectedIds.has(route.endpoint_id))
      : routes;
    const selectedIds = new Set(filterRoutesByDecisions(activeRoutes, decisions).map((route) => route.endpoint_id));

    for (const row of routerRows) {
      if (decisions.drop) {
        const reason = decisions.reason
          ? `Filtered by router transform: ${decisions.reason}`
          : 'Filtered by router transform';
        await markDead(db, row.id, reason);
        result.dropped += 1;
        continue;
      }
      if (!selectedIds.has(row.endpoint_id) || deliveryExcludedByDecisions(row, decisions)) {
        await markDead(db, row.id, 'Filtered by router transform: endpoint excluded');
        result.dropped += 1;
        continue;
      }
      const storedEligibleAt =
        row.first_eligible_at instanceof Date
          ? row.first_eligible_at.toISOString()
          : row.first_eligible_at;
      const firstEligibleAt =
        storedEligibleAt ??
        computeDecisionEligibleAt(row.event_received_at, row.initial_delay_ms, decisions.delay_ms, decisions.defer_until);
      await markPending(db, row.id, {
        transformedBody,
        transformedHeaders,
        transformedQuery,
        firstEligibleAt,
        endpointUrlOverride: decisions.endpoint_urls
          ? resolveDynamicEndpointUrl(
              decisions,
              row.endpoint_id,
              Number(row.endpoint_dynamic) === 1,
              Number(row.event_signature_valid) === 1 || Number(row.event_auth_token_valid) === 1,
            )
          : undefined,
      });
      result.requeued += 1;
    }
  }

  return result;
}
