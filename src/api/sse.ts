import type { FastifyPluginAsync } from 'fastify';
import { Client } from 'pg';
import { deliveryEvents } from '../delivery/worker.js';

const BATCH_INTERVAL_MS = 5000;
let pgNotifyClient: Client | null = null;

export async function startSsePgListener(dbUrl: string): Promise<void> {
  if (pgNotifyClient) return;
  try {
    const client = new Client({ connectionString: dbUrl });
    client.on('notification', (msg) => {
      if (msg.channel === 'hookrelay_delivery_update') {
        if (activeClients.size === 0) return;
        pendingDeliveryUpdates++;
        scheduleFlush();
      }
    });
    client.on('error', () => {});
    await client.connect();
    await client.query('LISTEN hookrelay_delivery_update');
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

// Global registry of active SSE connections
const activeClients = new Set<(event: string, data: any) => void>();

// Server-side coalescing state so high webhook volume doesn't flood browsers
let pendingNewEvents = 0;
let pendingDeliveryUpdates = 0;
let flushTimerId: NodeJS.Timeout | null = null;

function flushBatch(): void {
  flushTimerId = null;
  if (pendingNewEvents === 0 && pendingDeliveryUpdates === 0) return;

  const payload = {
    new_events: pendingNewEvents,
    delivery_updates: pendingDeliveryUpdates,
    timestamp: new Date().toISOString(),
  };

  pendingNewEvents = 0;
  pendingDeliveryUpdates = 0;

  if (activeClients.size === 0) return;
  for (const send of activeClients) {
    send('batch:update', payload);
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
    pendingNewEvents++;
    scheduleFlush();
    return;
  }

  if (event === 'delivery:update') {
    pendingDeliveryUpdates++;
    scheduleFlush();
    return;
  }

  for (const send of activeClients) {
    send(event, data);
  }
}

export const sseRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/stream', async (request, reply) => {
    // SSE headers
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    const send = (event: string, data: any) => {
      reply.raw.write(`event: ${event}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    activeClients.add(send);

    // Heartbeat every 15 seconds to keep connection alive
    const heartbeatId = setInterval(() => {
      reply.raw.write(': heartbeat\n\n');
    }, 15000);

    // Initial message
    send('connected', {
      timestamp: new Date().toISOString(),
      batch_interval_ms: BATCH_INTERVAL_MS,
    });

    // Cleanup on disconnect
    request.raw.on('close', () => {
      clearInterval(heartbeatId);
      activeClients.delete(send);
      if (activeClients.size === 0 && flushTimerId) {
        clearTimeout(flushTimerId);
        flushTimerId = null;
        pendingNewEvents = 0;
        pendingDeliveryUpdates = 0;
      }
    });

    // Tell Fastify not to send standard response
    reply.hijack();
  });
};
