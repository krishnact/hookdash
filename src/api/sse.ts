import type { FastifyPluginAsync } from 'fastify';
import { Client } from 'pg';
import { deliveryEvents } from '../delivery/worker.js';
import { DEFAULT_ORG_ID } from '../organizations.js';
import { extractRequestedWorkspaces } from '../workspaces.js';

const BATCH_INTERVAL_MS = 5000;
export const SSE_EVENT_NEW_CHANNEL = 'hookrelay_event_new';
export const SSE_DELIVERY_UPDATE_CHANNEL = 'hookrelay_delivery_update';
let pgNotifyClient: Client | null = null;

function parseScopePayload(raw: string | undefined): { organizationId: string | null; workspaceSlug: string } {
  const value = (raw || 'default').trim();
  if (value.includes(':')) {
    const sep = value.indexOf(':');
    return {
      organizationId: value.slice(0, sep).trim() || null,
      workspaceSlug: value.slice(sep + 1).trim().toLowerCase() || 'default',
    };
  }
  return { organizationId: null, workspaceSlug: value.toLowerCase() || 'default' };
}

function noteNewEvent(workspaceSlug: string, organizationId?: string | null): void {
  const wsSlug = workspaceSlug.trim().toLowerCase() || 'default';
  const orgId = organizationId || DEFAULT_ORG_ID;
  const scopeKey = `${orgId}:${wsSlug}`;
  pendingNewByScope.set(scopeKey, (pendingNewByScope.get(scopeKey) ?? 0) + 1);
  pendingNewByOrg.set(orgId, (pendingNewByOrg.get(orgId) ?? 0) + 1);
  scheduleFlush();
}

function noteDeliveryUpdate(organizationId?: string | null): void {
  const orgId = organizationId || DEFAULT_ORG_ID;
  pendingDeliveryByOrg.set(orgId, (pendingDeliveryByOrg.get(orgId) ?? 0) + 1);
  scheduleFlush();
}

/** Tell API dashboard listeners that ingest/drain committed a new event. */
export async function notifyDashboardEventNew(
  db: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  workspaceSlug: string,
  organizationId?: string | null,
): Promise<void> {
  const slug = (workspaceSlug || 'default').trim().toLowerCase() || 'default';
  const payload = organizationId ? `${organizationId}:${slug}` : slug;
  await db.query(`SELECT pg_notify('${SSE_EVENT_NEW_CHANNEL}', $1)`, [payload]).catch(() => {});
}

export async function startSsePgListener(dbUrl: string): Promise<void> {
  if (pgNotifyClient) return;
  try {
    const client = new Client({ connectionString: dbUrl });
    client.on('notification', (msg) => {
      if (activeClients.size === 0) return;
      if (msg.channel === SSE_DELIVERY_UPDATE_CHANNEL) {
        const scope = parseScopePayload(typeof msg.payload === 'string' ? msg.payload : undefined);
        noteDeliveryUpdate(scope.organizationId);
        return;
      }
      if (msg.channel === SSE_EVENT_NEW_CHANNEL) {
        const scope = parseScopePayload(typeof msg.payload === 'string' ? msg.payload : undefined);
        noteNewEvent(scope.workspaceSlug, scope.organizationId);
      }
    });
    client.on('error', () => {});
    await client.connect();
    await client.query(`LISTEN ${SSE_DELIVERY_UPDATE_CHANNEL}`);
    await client.query(`LISTEN ${SSE_EVENT_NEW_CHANNEL}`);
    pgNotifyClient = client;
  } catch {
    // Non-fatal; dashboard still updates via manual refresh or local events
  }
}

export async function stopSsePgListener(): Promise<void> {
  if (pgNotifyClient) {
    const c = pgNotifyClient;
    pgNotifyClient = null;
    await c.end().catch(() => {});
  }
}

// Global registry of active SSE connections strictly scoped by organization (+ optional workspace filter)
interface SseClient {
  organizationId: string;
  workspaces: string[] | null;
  send: (event: string, data: any) => void;
}
const activeClients = new Set<SseClient>();

// Server-side coalescing state scoped by organization so tenants never observe each other's counts.
const pendingNewByScope = new Map<string, number>();
const pendingNewByOrg = new Map<string, number>();
const pendingDeliveryByOrg = new Map<string, number>();
let flushTimerId: NodeJS.Timeout | null = null;

function flushBatch(): void {
  flushTimerId = null;
  if (pendingNewByOrg.size === 0 && pendingDeliveryByOrg.size === 0) return;

  const byScope = new Map(pendingNewByScope);
  const byOrg = new Map(pendingNewByOrg);
  const deliveriesByOrg = new Map(pendingDeliveryByOrg);
  const timestamp = new Date().toISOString();

  pendingNewByScope.clear();
  pendingNewByOrg.clear();
  pendingDeliveryByOrg.clear();

  if (activeClients.size === 0) return;
  for (const client of activeClients) {
    let newCount = 0;
    if (!client.workspaces) {
      newCount = byOrg.get(client.organizationId) ?? 0;
    } else {
      for (const wsSlug of client.workspaces) {
        newCount += byScope.get(`${client.organizationId}:${wsSlug}`) ?? 0;
      }
    }
    const deliveries = deliveriesByOrg.get(client.organizationId) ?? 0;
    if (newCount === 0 && deliveries === 0) continue;
    client.send('batch:update', {
      new_events: newCount,
      delivery_updates: deliveries,
      workspace: client.workspaces ? client.workspaces.join(',') : undefined,
      timestamp,
    });
  }
}

function scheduleFlush(): void {
  if (flushTimerId || activeClients.size === 0) return;
  flushTimerId = setTimeout(flushBatch, BATCH_INTERVAL_MS);
  flushTimerId.unref?.();
}

// Coalesce delivery worker updates into the shared 5-second batch window
deliveryEvents.on('delivery:update', (payload: any) => {
  if (activeClients.size === 0) return;
  noteDeliveryUpdate(typeof payload?.organization_id === 'string' ? payload.organization_id : null);
});

/**
 * Broadcast an event to active dashboard SSE connections in the matching organization.
 * High-frequency events (event:new, delivery:update) are coalesced and flushed
 * once every 5 seconds as a compact batch:update frame to save bandwidth.
 */
export function broadcastSSE(event: string, data: any): void {
  if (activeClients.size === 0) return;

  if (event === 'event:new') {
    noteNewEvent(
      typeof data?.workspace_slug === 'string' ? data.workspace_slug : 'default',
      typeof data?.organization_id === 'string' ? data.organization_id : null,
    );
    return;
  }

  if (event === 'delivery:update') {
    noteDeliveryUpdate(typeof data?.organization_id === 'string' ? data.organization_id : null);
    return;
  }

  const targetOrgId = typeof data?.organization_id === 'string' ? data.organization_id : null;
  for (const client of activeClients) {
    if (targetOrgId && client.organizationId !== targetOrgId) continue;
    client.send(event, data);
  }
}

export const sseRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/stream', async (request, reply) => {
    const organizationId = request.authUser?.organization_id ?? DEFAULT_ORG_ID;
    const requestedWorkspaces = extractRequestedWorkspaces(request);

    // SSE headers. EventSource with credentials cannot use Access-Control-Allow-Origin: *.
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : '';
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...(origin
        ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Credentials': 'true',
            Vary: 'Origin',
          }
        : {}),
    });

    const send = (event: string, data: any) => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const client: SseClient = { organizationId, workspaces: requestedWorkspaces, send };
    activeClients.add(client);

    // Heartbeat every 15 seconds to keep connection alive
    const heartbeatId = setInterval(() => {
      reply.raw.write(': heartbeat\n\n');
    }, 15000);

    // Initial message
    send('connected', {
      timestamp: new Date().toISOString(),
      batch_interval_ms: BATCH_INTERVAL_MS,
      organization_id: organizationId,
      workspace: requestedWorkspaces ? requestedWorkspaces.join(',') : 'all',
    });

    // Cleanup on disconnect
    request.raw.on('close', () => {
      clearInterval(heartbeatId);
      activeClients.delete(client);
      if (activeClients.size === 0 && flushTimerId) {
        clearTimeout(flushTimerId);
        flushTimerId = null;
        pendingNewByScope.clear();
        pendingNewByOrg.clear();
        pendingDeliveryByOrg.clear();
      }
    });

    // Tell Fastify not to send standard response
    reply.hijack();
  });
};
