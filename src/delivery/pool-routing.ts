import { nanoid } from 'nanoid';
import type { Pool, PoolClient } from 'pg';
import { ensureDefaultRouter } from '../default-router.js';
import { computeFirstEligibleAt } from './delay.js';

type Queryable = Pool | PoolClient;

export interface CommonPoolEventInput {
  poolEventId: string;
  poolSourceId: string;
  eventType: string | null;
  headers: Record<string, string>;
  body: string;
  query?: string;
  contentType?: string | null;
  signatureValid?: boolean | number | null;
  authTokenValid?: boolean | number | null;
  receivedAt?: string | Date | null;
}

export interface CommonPoolRouteResult {
  status: 'routed' | 'unrouted';
  note: string;
  targetOrganizationId?: string;
  createdEventIds: string[];
  createdDeliveryIds: string[];
}

export function extractDomainIdFromRequest(
  query: string,
  headers: Record<string, string>,
  body: string,
): string | null {
  const qs = query.startsWith('?') ? query.slice(1) : query;
  const fromQuery = new URLSearchParams(qs).get('domain_id')?.trim().toLowerCase();
  if (fromQuery) return fromQuery;

  const fromHeader = headers['x-hookrelay-domain-id']?.trim().toLowerCase();
  if (fromHeader) return fromHeader;

  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).domain_id;
      if (typeof value === 'string' && value.trim()) {
        return value.trim().toLowerCase();
      }
    }
  } catch {
    // Non-JSON payload
  }
  return null;
}

export function extractPoolEventType(fallbackEventType: string | null, body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['event_type', 'eventType', 'eventtype', 'EventType']) {
        const val = obj[key];
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
    }
  } catch {
    // Non-JSON payload
  }
  return fallbackEventType?.trim() || null;
}

interface MatchedPoolEndpoint {
  endpoint_id: string;
  workspace_id: string;
  router_id: string | null;
  initial_delay_ms: number;
}

async function updatePoolEventStatus(
  db: Queryable,
  poolEventId: string,
  status: 'routed' | 'unrouted',
  note: string,
): Promise<void> {
  await db.query(
    `UPDATE events
     SET pool_routing_status = $1, pool_routing_note = $2
     WHERE id = $3`,
    [status, note, poolEventId],
  );
}

/**
 * Route a verified common-pool event to the target organization matching domain_id
 * and fan out isolated event copies + deliveries across all matching endpoints of that organization.
 */
export async function routeCommonPoolEvent(
  db: Queryable,
  input: CommonPoolEventInput,
): Promise<CommonPoolRouteResult> {
  const domainId = extractDomainIdFromRequest(input.query ?? '', input.headers, input.body);
  if (!domainId) {
    const note = 'Missing domain_id (query param, x-hookrelay-domain-id header, or payload field).';
    await updatePoolEventStatus(db, input.poolEventId, 'unrouted', note);
    return { status: 'unrouted', note, createdEventIds: [], createdDeliveryIds: [] };
  }

  const orgRes = await db.query<{ id: string; slug: string; status: string; is_site_admin: number }>(
    `SELECT id, slug, status, is_site_admin
     FROM organizations
     WHERE LOWER(domain_id) = $1
     LIMIT 1`,
    [domainId],
  );
  const targetOrg = orgRes.rows[0];
  if (!targetOrg) {
    const note = `Unknown organization domain_id "${domainId}".`;
    await updatePoolEventStatus(db, input.poolEventId, 'unrouted', note);
    return { status: 'unrouted', note, createdEventIds: [], createdDeliveryIds: [] };
  }
  if (targetOrg.status === 'suspended') {
    const note = `Organization "${targetOrg.slug}" is suspended.`;
    await updatePoolEventStatus(db, input.poolEventId, 'unrouted', note);
    return { status: 'unrouted', note, targetOrganizationId: targetOrg.id, createdEventIds: [], createdDeliveryIds: [] };
  }

  const eventType = extractPoolEventType(input.eventType, input.body);
  if (!eventType) {
    const note = `Missing event_type for domain_id "${domainId}".`;
    await updatePoolEventStatus(db, input.poolEventId, 'unrouted', note);
    return { status: 'unrouted', note, targetOrganizationId: targetOrg.id, createdEventIds: [], createdDeliveryIds: [] };
  }

  // Match explicit subscriptions + any active endpoint in the target organization registered for event_type
  // (spanning all house-cleaning workspaces inside targetOrg).
  const matchedMap = new Map<string, MatchedPoolEndpoint>();

  const explicitSubs = await db.query<{
    endpoint_id: string | null;
    router_id: string | null;
    ep_id: string | null;
    workspace_id: string | null;
    initial_delay_ms: number | null;
  }>(
    `SELECT ps.endpoint_id, ps.router_id, e.id AS ep_id, e.workspace_id, e.initial_delay_ms
     FROM organization_pool_subscriptions ps
     LEFT JOIN endpoints e ON e.id = ps.endpoint_id AND e.organization_id = $2 AND e.active = 1
     WHERE ps.pool_source_id = $1
       AND ps.organization_id = $2
       AND ps.event_type = $3
       AND ps.active = 1`,
    [input.poolSourceId, targetOrg.id, eventType],
  );
  for (const row of explicitSubs.rows) {
    if (row.ep_id && row.workspace_id) {
      matchedMap.set(row.ep_id, {
        endpoint_id: row.ep_id,
        workspace_id: row.workspace_id,
        router_id: row.router_id ?? null,
        initial_delay_ms: Number(row.initial_delay_ms ?? 0),
      });
    }
  }

  const byEventType = await db.query<{
    id: string;
    workspace_id: string;
    initial_delay_ms: number;
  }>(
    `SELECT id, workspace_id, initial_delay_ms
     FROM endpoints
     WHERE organization_id = $1
       AND event_type = $2
       AND active = 1`,
    [targetOrg.id, eventType],
  );
  for (const row of byEventType.rows) {
    if (!matchedMap.has(row.id)) {
      matchedMap.set(row.id, {
        endpoint_id: row.id,
        workspace_id: row.workspace_id,
        router_id: null,
        initial_delay_ms: Number(row.initial_delay_ms ?? 0),
      });
    }
  }

  const matched = [...matchedMap.values()];
  if (matched.length === 0) {
    const note = `No active endpoints for domain_id "${domainId}" and event_type "${eventType}".`;
    await updatePoolEventStatus(db, input.poolEventId, 'unrouted', note);
    return { status: 'unrouted', note, targetOrganizationId: targetOrg.id, createdEventIds: [], createdDeliveryIds: [] };
  }

  // Group matched endpoints by workspace so each workspace gets a clean isolated event copy.
  const byWorkspace = new Map<string, MatchedPoolEndpoint[]>();
  for (const ep of matched) {
    const list = byWorkspace.get(ep.workspace_id) ?? [];
    list.push(ep);
    byWorkspace.set(ep.workspace_id, list);
  }

  const sigVal = input.signatureValid == null ? null : input.signatureValid === true || Number(input.signatureValid) === 1 ? 1 : 0;
  const tokVal = input.authTokenValid === true || Number(input.authTokenValid) === 1 ? 1 : 0;
  const receivedAt =
    input.receivedAt instanceof Date
      ? input.receivedAt.toISOString()
      : input.receivedAt || new Date().toISOString();

  const createdEventIds: string[] = [];
  const createdDeliveryIds: string[] = [];

  for (const [workspaceId, endpoints] of byWorkspace.entries()) {
    const tenantEventId = `evt_${nanoid(12)}`;
    await db.query(
      `INSERT INTO events (
         id, organization_id, workspace_id, source_id, origin_pool_event_id,
         event_type, headers, body, query, content_type, signature_valid, auth_token_valid, received_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz)`,
      [
        tenantEventId,
        targetOrg.id,
        workspaceId,
        input.poolSourceId,
        input.poolEventId,
        eventType,
        JSON.stringify(input.headers),
        input.body,
        input.query ?? '',
        input.contentType ?? input.headers['content-type'] ?? null,
        sigVal,
        tokVal,
        receivedAt,
      ],
    );
    createdEventIds.push(tenantEventId);

    const defaultRouterId = await ensureDefaultRouter(db, workspaceId, targetOrg.id);
    for (const ep of endpoints) {
      const deliveryId = `del_${nanoid(12)}`;
      const firstEligibleAt = computeFirstEligibleAt(receivedAt, ep.initial_delay_ms);
      await db.query(
        `INSERT INTO deliveries (
           id, event_id, router_id, endpoint_id, status, first_eligible_at
         )
         VALUES ($1, $2, $3, $4, 'pending', $5::timestamptz)`,
        [deliveryId, tenantEventId, ep.router_id ?? defaultRouterId, ep.endpoint_id, firstEligibleAt],
      );
      createdDeliveryIds.push(deliveryId);
    }
  }

  const note = `Routed to ${targetOrg.slug} (${matched.length} endpoint${matched.length === 1 ? '' : 's'}).`;
  await updatePoolEventStatus(db, input.poolEventId, 'routed', note);

  return {
    status: 'routed',
    note,
    targetOrganizationId: targetOrg.id,
    createdEventIds,
    createdDeliveryIds,
  };
}
