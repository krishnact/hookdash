import type { Pool, PoolClient } from 'pg';
import { applyTransform, type TransformDecisions, resolveDynamicEndpointUrl } from './transform.js';
import { buildDeliveryContext } from './templates.js';
import { runRoutingHook } from './routing-hooks.js';
import {
  filterRoutesForEvent,
  insertRouteDeliveries,
  type RouteMatch,
} from '../routing.js';

type Queryable = Pool | PoolClient;

export interface DispatchEventInput {
  eventId: string;
  routes: RouteMatch[];
  receivedAt?: string | Date | null;
  immediate?: boolean;
  idPrefix?: string;
  skipDedupe?: boolean;
  workspace: { id: string; slug: string };
  source: { id: string; name: string; provider: string };
  eventType: string | null;
  headers: Record<string, string>;
  body: string;
  query?: string;
  signatureValid?: boolean | number | null;
  authTokenValid?: boolean | number | null;
  contentType?: string | null;
}

export type EventRegistry = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

export function buildEventRegistry(routes: RouteMatch[]): EventRegistry {
  const mutable = Object.create(null) as Record<string, Record<string, string[]>>;
  for (const route of routes) {
    const domainId = route.endpoint_domain_id?.trim().toLowerCase();
    const eventType = route.endpoint_event_type?.trim();
    if (!domainId || !eventType) continue;
    const byEventType = mutable[domainId] ?? (mutable[domainId] = Object.create(null) as Record<string, string[]>);
    const endpointIds = byEventType[eventType] ?? (byEventType[eventType] = []);
    if (!endpointIds.includes(route.endpoint_id)) endpointIds.push(route.endpoint_id);
  }

  const frozen = Object.create(null) as Record<string, Readonly<Record<string, readonly string[]>>>;
  for (const [domainId, byEventType] of Object.entries(mutable)) {
    const frozenByEventType = Object.create(null) as Record<string, readonly string[]>;
    for (const [eventType, endpointIds] of Object.entries(byEventType)) {
      frozenByEventType[eventType] = Object.freeze([...endpointIds]);
    }
    frozen[domainId] = Object.freeze(frozenByEventType);
  }
  return Object.freeze(frozen);
}

function payloadEventType(body: string): string | null {
  try {
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const event = payload as Record<string, unknown>;
    for (const key of ['event_type', 'eventType', 'eventtype', 'EventType']) {
      const value = event[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function queryDomainId(query: string): string | null {
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  const value = params.get('domain_id')?.trim().toLowerCase();
  return value || null;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

export function endpointMatchesSelector(route: RouteMatch, selector: string): boolean {
  const needle = normalizeKey(selector);
  if (!needle) return false;
  if (normalizeKey(route.endpoint_id) === needle) return true;
  if (route.endpoint_name && normalizeKey(route.endpoint_name) === needle) return true;
  if (route.endpoint_url && normalizeKey(route.endpoint_url) === needle) return true;
  return false;
}

export function deliveryExcludedByDecisions(
  delivery: { endpoint_id: string; endpoint_name?: string | null; endpoint_url?: string | null },
  decisions: TransformDecisions,
): boolean {
  const route = {
    endpoint_id: delivery.endpoint_id,
    endpoint_name: delivery.endpoint_name ?? null,
    endpoint_url: delivery.endpoint_url ?? '',
  } as RouteMatch;
  if (decisions.include_endpoints?.length) {
    const included = decisions.include_endpoints.some((selector) => endpointMatchesSelector(route, selector));
    if (!included) return true;
  }
  if (decisions.exclude_endpoints?.length) {
    return decisions.exclude_endpoints.some((selector) => endpointMatchesSelector(route, selector));
  }
  return false;
}

export function filterRoutesByDecisions(routes: RouteMatch[], decisions: TransformDecisions): RouteMatch[] {
  let next = routes;
  if (decisions.include_endpoints?.length) {
    next = next.filter((route) =>
      decisions.include_endpoints!.some((selector) => endpointMatchesSelector(route, selector)),
    );
  }
  if (decisions.exclude_endpoints?.length) {
    next = next.filter(
      (route) => !decisions.exclude_endpoints!.some((selector) => endpointMatchesSelector(route, selector)),
    );
  }
  return next;
}

function groupRoutesByRouter(routes: RouteMatch[]): RouteMatch[][] {
  const groups = new Map<string, RouteMatch[]>();
  for (const route of routes) {
    const list = groups.get(route.router_id) ?? [];
    list.push(route);
    groups.set(route.router_id, list);
  }
  return [...groups.values()];
}

async function claimDedupeKey(
  db: Queryable,
  routerId: string,
  eventId: string,
  decisions: TransformDecisions,
): Promise<boolean> {
  if (!decisions.dedupe_key) return true;
  const windowMs = decisions.dedupe_window_ms ?? 86_400_000;
  const expiresAt = new Date(Date.now() + windowMs).toISOString();
  await db.query(
    `DELETE FROM router_dedupe_keys
     WHERE router_id = $1 AND dedupe_key = $2 AND expires_at <= NOW()`,
    [routerId, decisions.dedupe_key],
  );
  const inserted = await db.query(
    `INSERT INTO router_dedupe_keys (router_id, dedupe_key, event_id, expires_at)
     VALUES ($1, $2, $3, $4::timestamptz)
     ON CONFLICT (router_id, dedupe_key) DO NOTHING
     RETURNING dedupe_key`,
    [routerId, decisions.dedupe_key, eventId, expiresAt],
  );
  return (inserted.rowCount ?? 0) > 0;
}

export async function dispatchEventDeliveries(
  db: Queryable,
  input: DispatchEventInput,
): Promise<string[]> {
  const ids: string[] = [];
  const eventRegistry = buildEventRegistry(input.routes);
  const domainId = queryDomainId(input.query ?? '');
  const registryEventType = payloadEventType(input.body) ?? input.eventType;
  const registeredEndpointIds =
    domainId && registryEventType
      ? eventRegistry[domainId]?.[registryEventType]
      : undefined;
  const registrySelection = registeredEndpointIds?.length ? [...registeredEndpointIds] : null;
  const preRoutingPlatform = Object.freeze({ eventRegistry });
  for (const candidateRoutes of groupRoutesByRouter(input.routes)) {
    let routerRoutes = candidateRoutes;
    let first = routerRoutes[0];
    let endpoints = routerRoutes.map((route) => ({
      id: route.endpoint_id,
      name: route.endpoint_name,
      url: route.endpoint_url,
      dynamic: Number(route.endpoint_dynamic) === 1,
    }));

    let transformedBody: string | null = null;
    let transformedHeaders: Record<string, string> | null = null;
    let transformedQuery: string | null = null;
    let decisions: TransformDecisions = { drop: false };
    let transformError: string | null = null;
    let endpointUrlOverrides: Record<string, string> = {};

    const buildContext = (
      body: string,
      headers: Record<string, string>,
      query: string,
      eventType: string | null,
    ) =>
      buildDeliveryContext({
        source: input.source,
        endpoint: {
          id: first.endpoint_id,
          url: first.endpoint_url,
          drain_policy: 'fifo',
          batch_size: null,
          batch_window_ms: null,
          dynamic: Number(first.endpoint_dynamic) === 1,
        },
        router: { id: first.router_id, name: first.router_name, endpoints },
        workspace: input.workspace,
        eventType,
        requestHeaders: headers,
        rawBody: body,
        query,
        contentType: input.contentType ?? headers['content-type'] ?? null,
        receivedAt: input.receivedAt ?? null,
        signatureValid: input.signatureValid ?? null,
        eventId: input.eventId,
      });

    const initialHeaders = { ...input.headers };
    let eventBody = input.body;
    let eventHeaders = { ...initialHeaders };
    let eventQuery = input.query ?? '';
    let eventType = registrySelection ? registryEventType : input.eventType;
    let hasRoutingHook = false;
    let endpointSelectionApplied = false;
    let processingStage = 'pre-routing hook';
    try {
      const preHook = await runRoutingHook('pre-routing', first.router_name, {
        body: eventBody,
        headers: eventHeaders,
        query: eventQuery,
        eventType,
        sourceName: input.source.name,
        context: buildContext(eventBody, eventHeaders, eventQuery, eventType),
        platform: preRoutingPlatform,
      });
      if (preHook) {
        hasRoutingHook = true;
        eventBody = preHook.body;
        eventHeaders = preHook.headers;
        eventQuery = preHook.query;
        eventType = preHook.eventType;
      }
      const selectedEndpointIds = preHook?.endpointIds ?? registrySelection;
      if (selectedEndpointIds !== null && selectedEndpointIds !== undefined) {
        const selected = new Set(selectedEndpointIds);
        routerRoutes = routerRoutes.filter((route) => selected.has(route.endpoint_id));
        endpointSelectionApplied = true;
      }
      routerRoutes = filterRoutesForEvent(routerRoutes, eventType);
      if (routerRoutes.length === 0) continue;
      first = routerRoutes[0];
      endpoints = routerRoutes.map((route) => ({
        id: route.endpoint_id,
        name: route.endpoint_name,
        url: route.endpoint_url,
        dynamic: Number(route.endpoint_dynamic) === 1,
      }));

      if (first.router_transform_script && first.router_transform_script.trim()) {
        processingStage = 'router transform';
        const transformed = applyTransform(first.router_transform_script, {
          body: eventBody,
          headers: eventHeaders,
          query: eventQuery,
          eventType,
          sourceName: input.source.name,
          context: buildContext(eventBody, eventHeaders, eventQuery, eventType),
        });
        decisions = transformed.decisions;
        for (const endpointId of Object.keys(decisions.endpoint_urls ?? {})) {
          const route = candidateRoutes.find((item) => item.endpoint_id === endpointId);
          if (!route) throw new Error(`Transform returned an unknown endpoint id "${endpointId}".`);
          if (!routerRoutes.some((item) => item.endpoint_id === endpointId)) continue;
          const resolvedUrl = resolveDynamicEndpointUrl(
            decisions,
            endpointId,
            Number(route.endpoint_dynamic) === 1,
            input.signatureValid === true ||
              Number(input.signatureValid) === 1 ||
              input.authTokenValid === true ||
              Number(input.authTokenValid) === 1,
          );
          if (resolvedUrl) endpointUrlOverrides[endpointId] = resolvedUrl;
        }
        eventBody = transformed.body;
        eventHeaders = transformed.headers;
        eventQuery = transformed.query;
        hasRoutingHook = true;
        if (transformed.dropped) {
          decisions = { ...decisions, drop: true, reason: transformed.dropReason ?? decisions.reason };
        }
      }

      processingStage = 'post-routing hook';
      const postHook = await runRoutingHook('post-routing', first.router_name, {
        body: eventBody,
        headers: eventHeaders,
        query: eventQuery,
        eventType,
        sourceName: input.source.name,
        context: buildContext(eventBody, eventHeaders, eventQuery, eventType),
        platform: preRoutingPlatform,
      });
      if (postHook) {
        hasRoutingHook = true;
        eventBody = postHook.body;
        eventHeaders = postHook.headers;
        eventQuery = postHook.query;
        eventType = postHook.eventType;
      }
      if (hasRoutingHook) {
        transformedBody = eventBody;
        transformedHeaders = eventHeaders;
        transformedQuery = eventQuery;
      }
    } catch (err) {
      const fallbackRoutes = endpointSelectionApplied
        ? routerRoutes
        : registrySelection
          ? candidateRoutes.filter((route) => registrySelection.includes(route.endpoint_id))
          : candidateRoutes;
      routerRoutes = endpointSelectionApplied
        ? fallbackRoutes
        : filterRoutesForEvent(fallbackRoutes, eventType);
      if (routerRoutes.length === 0) continue;
      first = routerRoutes[0];
      transformError = `${processingStage} error: ${(err as Error).message}`;
    }

    if (transformError) {
      const policy = first.router_transform_failure_policy === 'passthrough' ? 'passthrough' : 'park';
      if (policy === 'passthrough') {
        ids.push(
          ...(await insertRouteDeliveries(db, {
            eventId: input.eventId,
            routes: routerRoutes,
            receivedAt: input.receivedAt,
            immediate: input.immediate,
            idPrefix: input.idPrefix,
            status: 'pending',
            lastError: transformError,
            transformedBody: input.body,
            transformedHeaders: initialHeaders,
            transformedQuery: input.query ?? '',
          })),
        );
      } else {
        ids.push(
          ...(await insertRouteDeliveries(db, {
            eventId: input.eventId,
            routes: routerRoutes,
            receivedAt: input.receivedAt,
            immediate: input.immediate,
            idPrefix: input.idPrefix,
            status: 'transform_failed',
            lastError: transformError,
            transformFailedStage: 'router',
          })),
        );
      }
      continue;
    }

    const selected = filterRoutesByDecisions(routerRoutes, decisions);
    if (selected.length === 0) continue;

    let dropReason: string | null = null;
    if (decisions.drop) {
      dropReason = decisions.reason
        ? `Filtered by router transform: ${decisions.reason}`
        : 'Filtered by router transform';
    } else if (!input.skipDedupe && decisions.dedupe_key) {
      const claimed = await claimDedupeKey(db, first.router_id, input.eventId, decisions);
      if (!claimed) {
        dropReason = `Duplicate router dedupe_key "${decisions.dedupe_key}"`;
      }
    }

    ids.push(
      ...(await insertRouteDeliveries(db, {
        eventId: input.eventId,
        routes: selected,
        receivedAt: input.receivedAt,
        immediate: input.immediate,
        idPrefix: input.idPrefix,
        status: dropReason ? 'dead' : 'pending',
        lastError: dropReason,
        maxRetries: decisions.max_retries ?? null,
        delayMs: decisions.delay_ms,
        deferUntil: decisions.defer_until ?? null,
        transformedBody,
        transformedHeaders,
        transformedQuery,
        endpointUrlOverrides,
      })),
    );
  }
  return ids;
}
