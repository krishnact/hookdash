/**
 * Lightweight zero-dependency example destination server for hookrelay.
 *
 * Built-in destinations:
 *   - POST/GET http://localhost:3001/webhooks/orders
 *   - POST/GET http://localhost:3001/webhooks/payments
 *   - POST/GET http://localhost:3001/webhooks/<any importable set path>
 *   - GET      http://localhost:3001/            (inspect recent received webhooks)
 *   - GET      http://localhost:3001/health
 *
 * Run with:
 *   node examples/receiver.mjs
 */
import http from 'node:http';

const PORT = Number.parseInt(process.env.EXAMPLE_RECEIVER_PORT || '3001', 10);
const HOST = process.env.EXAMPLE_RECEIVER_HOST || '0.0.0.0';
const MAX_HISTORY = 50;

const received = [];

function record(route, req, rawBody) {
  let parsed = rawBody;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams);
  } catch {
    // Keep raw text body
  }

  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    route,
    method: req.method,
    received_at: new Date().toISOString(),
    event_id: req.headers['x-hookrelay-event-id'] ?? null,
    delivery_id: req.headers['x-hookrelay-delivery-id'] ?? null,
    attempt: req.headers['x-hookrelay-attempt'] ?? null,
    is_batch: req.headers['x-hookrelay-batch'] === 'true',
    payload: parsed,
  };

  received.unshift(entry);
  if (received.length > MAX_HISTORY) {
    received.length = MAX_HISTORY;
  }

  console.log(`[receiver] ${req.method} ${route} <- event=${entry.event_id ?? 'n/a'} attempt=${entry.attempt ?? '1'}`, JSON.stringify(parsed));
  return entry;
}

function isWebhookPath(url) {
  return url === '/webhooks/orders' || url === '/webhooks/payments' || url.startsWith('/webhooks/');
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', received_count: received.length }));
    return;
  }

  if (req.method === 'GET' && url === '/') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        {
          service: 'hookrelay example webhook receiver',
          endpoints: [
            `POST http://localhost:${PORT}/webhooks/orders`,
            `POST http://localhost:${PORT}/webhooks/payments`,
            `POST/GET http://localhost:${PORT}/webhooks/<set-path>`,
          ],
          recent_count: received.length,
          recent: received,
        },
        null,
        2,
      ),
    );
    return;
  }

  if ((req.method === 'POST' || req.method === 'GET') && isWebhookPath(url)) {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const entry = record(req.url || url, req, rawBody);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, destination: url, received_id: entry.id }));
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found', routes: ['/webhooks/*', '/health', '/'] }));
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log(`  hookrelay example receiver listening on http://localhost:${PORT}`);
  console.log(`  - Orders destination:   POST http://localhost:${PORT}/webhooks/orders`);
  console.log(`  - Payments destination: POST http://localhost:${PORT}/webhooks/payments`);
  console.log(`  - Importable sets:      POST/GET http://localhost:${PORT}/webhooks/<set-path>`);
  console.log(`  - Inspect received:     GET  http://localhost:${PORT}/`);
  console.log('');
});
