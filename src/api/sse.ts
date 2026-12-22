import type { FastifyPluginAsync } from 'fastify';
import { Client } from 'pg';
import { deliveryEvents } from '../delivery/worker.js';

const BATCH_INTERVAL_MS = 5000;
export const SSE_EVENT_NEW_CHANNEL = 'hookrelay_event_new';
export const SSE_DELIVERY_UPDATE_CHANNEL = 'hookrelay_delivery_update';
let pgNotifyClient: Client | null = null;

function noteNewEvent(workspaceSlug: string): void {
  pendingNewEvents++;
  const wsSlug = workspaceSlug.trim().toLowerCase() || 'default';
  pendingNewByWorkspace.set(wsSlug, (pendingNewByWorkspace.get(wsSlug) ?? 0) + 1);
  scheduleFlush();
}

/** Tell API dashboard listeners that ingest/drain committed a new event. */
export async function notifyDashboardEventNew(
  db: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  workspaceSlug: string,
): Promise<void> {
  const slug = (workspaceSlug || 'default').trim().toLowerCase() || 'default';
  await db.query(`SELECT pg_notify('${SSE_EVENT_NEW_CHANNEL}', $1)`, [slug]).catch(() => {});
}

export async function startSsePgListener(dbUrl: string): Promise<void> {
  if (pgNotifyClient) return;
  try {
    const client = new Client({ connectionString: dbUrl });
    client.on('notification', (msg) => {
      if (activeClients.size === 0) return;
      if (msg.channel === SSE_DELIVERY_UPDATE_CHANNEL) {
        pendingDeliveryUpdates++;
        scheduleFlush();
        return;
      }
      if (msg.channel === SSE_EVENT_NEW_CHANNEL) {
        noteNewEvent(typeof msg.payload === 'string' ? msg.payload : 'default');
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

// Global registry of active SSE connections (with optional workspace filter)
interface SseClient {
  workspace: string | null;
  send: (event: string, data: any) => void;
}
const activeClients = new Set<SseClient>();

// Server-side coalescing state so high webhook volume doesn't flood browsers
let pendingNewEvents = 0;
const pendingNewByWorkspace = new Map<string, number>();
let pendingDeliveryUpdates = 0;
let flushTimerId: NodeJS.Timeout | null = null;

function flushBatch(): void {
  flushTimerId = null;
  if (pendingNewEvents === 0 && pendingDeliveryUpdates === 0) return;

  const totalNew = pendingNewEvents;
  const byWs = new Map(pendingNewByWorkspace);
  const deliveries = pendingDeliveryUpdates;
  const timestamp = new Date().toISOString();

  pendingNewEvents = 0;
  pendingNewByWorkspace.clear();
  pendingDeliveryUpdates = 0;

  if (activeClients.size === 0) return;
  for (const client of activeClients) {
    const newCount = client.workspace ? (byWs.get(client.workspace) ?? 0) : totalNew;
    if (newCount === 0 && deliveries === 0) continue;
    client.send('batch:update', {
      new_events: newCount,
      delivery_updates: deliveries,
      workspace: client.workspace ?? undefined,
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
deliveryEvents.on('delivery:update', () => {
  if (activeClients.size === 0) return;
  pendingDeliveryUpdates++;
  scheduleFlush();
});

/**
 * Broadcast an event to all active dashboard SSE connections.
 * High-frequency events (event:new, delivery:update) are coalesced and flushed
 * once every 5 seconds as a compact batch:update frame to save bandwidth.
 */
export function broadcastSSE(event: string, data: any): void {
  if (activeClients.size === 0) return;

  if (event === 'event:new') {
    noteNewEvent(typeof data?.workspace_slug === 'string' ? data.workspace_slug : 'default');
    return;
  }

  if (event === 'delivery:update') {
    pendingDeliveryUpdates++;
    scheduleFlush();
    return;
  }

  for (const client of activeClients) {
    client.send(event, data);
  }
}

export const sseRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/stream', async (request, reply) => {
    const query = (request.query ?? {}) as { workspace?: string };
    const wsHeader = request.headers['x-hookrelay-workspace'];
    const rawWs =
      typeof query.workspace === 'string' && query.workspace.trim()
        ? query.workspace
        : typeof wsHeader === 'string' && wsHeader.trim()
          ? wsHeader
          : null;
    const workspace = rawWs ? rawWs.trim().toLowerCase() : null;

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

    const client: SseClient = { workspace, send };
    activeClients.add(client);

    // Heartbeat every 15 seconds to keep connection alive
    const heartbeatId = setInterval(() => {
      reply.raw.write(': heartbeat\n\n');
    }, 15000);

    // Initial message
    send('connected', {
      timestamp: new Date().toISOString(),
      batch_interval_ms: BATCH_INTERVAL_MS,
      workspace: workspace ?? 'all',
    });

    // Cleanup on disconnect
    request.raw.on('close', () => {
      clearInterval(heartbeatId);
      activeClients.delete(client);
      if (activeClients.size === 0 && flushTimerId) {
        clearTimeout(flushTimerId);
        flushTimerId = null;
        pendingNewEvents = 0;
        pendingNewByWorkspace.clear();
        pendingDeliveryUpdates = 0;
      }
    });

    // Tell Fastify not to send standard response
    reply.hijack();
  });
};
