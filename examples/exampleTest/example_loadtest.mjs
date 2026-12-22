#!/usr/bin/env node
/**
 * Send payloads to hookrelay example sources and count deliveries on the
 * matching example endpoint paths.
 *
 *   node examples/exampleTest/example_loadtest.mjs --set set-basic --prepare
 */
import http from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const META = '_exampletest';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_DIR = path.resolve(SCRIPT_DIR, '../import');

const SET_ORDER = [
  'starter',
  'set-basic',
  'set-fanout',
  'set-join',
  'set-nxn',
  'set-transform',
  'set-delivery',
];

function parseArgs(argv) {
  const args = {
    set: 'set-basic',
    apiUrl: process.env.HOOKRELAY_API_URL || 'http://127.0.0.1:9090',
    ingestUrl: process.env.HOOKRELAY_INGEST_URL || process.env.HOOKRELAY_API_URL || 'http://127.0.0.1:9092',
    username: process.env.HOOKRELAY_USERNAME || '',
    password: process.env.HOOKRELAY_PASSWORD || '',
    listenHost: '0.0.0.0',
    receivePort: Number(process.env.RECEIVE_PORT || 3001),
    advertiseHost: process.env.ADVERTISE_HOST || '127.0.0.1',
    rate: 1,
    duration: 20,
    drain: 15,
    count: 0,
    timeoutMs: 10000,
    prepare: false,
    includeTls: false,
    receiverOnly: false,
    noClear: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value == null) throw new Error(`Missing value for ${key}`);
      return value;
    };
    switch (key) {
      case '--set': args.set = next(); break;
      case '--api-url': args.apiUrl = next(); break;
      case '--ingest-url': args.ingestUrl = next(); break;
      case '--username': args.username = next(); break;
      case '--password': args.password = next(); break;
      case '--listen-host': args.listenHost = next(); break;
      case '--receive-port': args.receivePort = Number(next()); break;
      case '--advertise-host': args.advertiseHost = next(); break;
      case '--rate': args.rate = Number(next()); break;
      case '--duration': args.duration = Number(next()); break;
      case '--drain': args.drain = Number(next()); break;
      case '--count': args.count = Number(next()); break;
      case '--timeout': args.timeoutMs = Number(next()) * 1000; break;
      case '--prepare': args.prepare = true; break;
      case '--include-tls': args.includeTls = true; break;
      case '--receiver-only': args.receiverOnly = true; break;
      case '--no-clear': args.noClear = true; break;
      case '--help':
      case '-h': args.help = true; break;
      default:
        throw new Error(`Unknown argument: ${key}`);
    }
  }
  return args;
}

function printHelp() {
  console.log(`Usage: node examples/exampleTest/example_loadtest.mjs [options]

  --set NAME           starter, set-basic, set-fanout, set-join, set-nxn,
                       set-transform, set-delivery, or all (default: set-basic)
  --prepare            Import the selected example sets, point their endpoints
                       at this receiver, and detach them from the default router
  --api-url URL        Dashboard/API base (default: HOOKRELAY_API_URL or :9090)
  --ingest-url URL     Webhook ingest base (default: HOOKRELAY_INGEST_URL or :9092)
  --username USER      Admin user for --prepare
  --password PASS      Admin password for --prepare
  --advertise-host H   Host workers should use to reach this receiver
  --receive-port PORT  Receiver port (default: 3001)
  --rate N             Payloads per second (default: 1)
  --duration SEC       Send for N seconds (default: 20, 0 = until Ctrl+C)
  --count N            Stop after N payloads (0 = unlimited)
  --drain SEC          Keep receiving after send stops (default: 15)
  --include-tls        Also expect the set-delivery HTTPS endpoint
  --receiver-only      Count incoming deliveries without sending
  --no-clear           Append reports instead of redrawing the terminal
`);
}

function selectedSets(name) {
  if (name === 'all') return SET_ORDER.filter((set) => set !== 'starter');
  if (!SET_ORDER.includes(name)) {
    throw new Error(`Unknown set "${name}". Use one of: ${SET_ORDER.join(', ')}, all`);
  }
  return [name];
}

function starterCatalog() {
  return {
    name: 'starter',
    sources: [
      { name: 'example-orders', allowGet: false },
      { name: 'example-payments', allowGet: false },
    ],
    endpoints: [
      { url: 'http://localhost:3001/webhooks/orders', path: '/webhooks/orders', method: 'POST' },
      { url: 'http://localhost:3001/webhooks/payments', path: '/webhooks/payments', method: 'POST' },
    ],
    routers: [
      {
        name: 'example-orders',
        source_names: ['example-orders'],
        endpoint_urls: ['http://localhost:3001/webhooks/orders'],
      },
      {
        name: 'example-payments',
        source_names: ['example-payments'],
        endpoint_urls: ['http://localhost:3001/webhooks/payments'],
      },
    ],
    files: null,
  };
}

async function loadImportSet(setName) {
  const dir = path.join(IMPORT_DIR, setName);
  const sources = JSON.parse(await readFile(path.join(dir, `${setName}.sources.json`), 'utf8'));
  const endpoints = JSON.parse(await readFile(path.join(dir, `${setName}.endpoints.json`), 'utf8'));
  const routers = JSON.parse(await readFile(path.join(dir, `${setName}.routers.json`), 'utf8'));
  return {
    name: setName,
    sources: (sources.sources || []).map((source) => ({
      name: source.name,
      allowGet: Boolean(source.allow_get),
    })),
    endpoints: (endpoints.endpoints || []).map((endpoint) => ({
      url: endpoint.url,
      path: new URL(endpoint.url).pathname,
      method: endpoint.http_method === 'GET' ? 'GET' : 'POST',
      tls: String(endpoint.url).startsWith('https://'),
    })),
    routers: routers.routers || [],
    files: {
      sources: sources,
      endpoints: endpoints,
      routers: routers,
    },
  };
}

async function loadCatalog(setNames) {
  const available = new Set(await readdir(IMPORT_DIR).catch(() => []));
  const catalog = [];
  for (const name of setNames) {
    if (name === 'starter') {
      catalog.push(starterCatalog());
      continue;
    }
    if (!available.has(name)) {
      throw new Error(`Example set files not found for ${name} in ${IMPORT_DIR}`);
    }
    catalog.push(await loadImportSet(name));
  }
  return catalog;
}

function payloadFor(sourceName, seq) {
  switch (sourceName) {
    case 'example-orders':
      return { type: 'order.created', id: `ord_${seq}`, status: 'paid', total: 42 };
    case 'example-payments':
      return { type: 'payment_intent.succeeded', id: `pi_${seq}`, amount: 1999 };
    case 'set-basic-inbox':
      return { type: 'demo.ping', ok: true, id: `basic_${seq}` };
    case 'set-fanout-store':
      return seq % 2 === 0
        ? { type: 'order.created', id: `fan_${seq}`, total: 42 }
        : { type: 'demo.ping', id: `fan_${seq}` };
    case 'set-join-shop':
      return { type: 'order.paid', id: `shop_${seq}` };
    case 'set-join-billing':
      return { type: 'invoice.paid', id: `inv_${seq}` };
    case 'set-nxn-orders':
      return { type: 'order.created', id: `nxn_ord_${seq}` };
    case 'set-nxn-refunds':
      return { type: 'refund.created', id: `nxn_ref_${seq}` };
    case 'set-transform-shop':
      return { type: 'order.created', id: `xf_${seq}`, status: 'paid', total: 19 };
    case 'set-delivery-hooks':
      return { type: 'job.created', id: `job_${seq}` };
    case 'set-delivery-query':
      return { type: 'ping', id: `qry_${seq}`, 'user.id': '42' };
    default:
      return { type: 'demo.ping', id: `evt_${seq}` };
  }
}

function expectedDeliveries(sourceName, payload, includeTls) {
  const type = String(payload.type || '');
  switch (sourceName) {
    case 'example-orders':
      return type.startsWith('order.') && payload.status !== 'cancelled' ? 1 : 0;
    case 'example-payments':
      return type.startsWith('payment_intent.') || type.startsWith('charge.') ? 1 : 0;
    case 'set-fanout-store':
      return type.startsWith('order.') ? 2 : 1;
    case 'set-nxn-orders':
      return type.startsWith('order.') ? 3 : 1;
    case 'set-nxn-refunds':
      return type.startsWith('refund.') ? 2 : 1;
    case 'set-transform-shop':
      return type.startsWith('order.') && payload.status !== 'cancelled' && payload.id ? 1 : 0;
    case 'set-delivery-hooks':
      return includeTls ? 2 : 1;
    default:
      return 1;
  }
}

function findMeta(value, found = []) {
  if (!value || typeof value !== 'object') return found;
  if (value[META] && typeof value[META] === 'object') found.push(value[META]);
  if (Array.isArray(value)) {
    for (const item of value) findMeta(item, found);
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === META) continue;
    if (key.startsWith(`${META}.`) || key.startsWith(`${META}[`)) continue;
    findMeta(child, found);
  }
  if (typeof value[`${META}.run`] === 'string') {
    found.push({
      run: value[`${META}.run`],
      seq: Number(value[`${META}.seq`]),
      source: value[`${META}.source`],
    });
  }
  return found;
}

function createStats() {
  return {
    run: Math.random().toString(16).slice(2, 10),
    sent: 0,
    accepted: 0,
    httpErrors: 0,
    networkErrors: 0,
    received: 0,
    receivedEvents: 0,
    matched: 0,
    unmatched: 0,
    expected: 0,
    bySource: new Map(),
    byPath: new Map(),
    lastError: '',
    status: new Map(),
  };
}

function bump(map, key, fields) {
  const current = map.get(key) || { sent: 0, accepted: 0, received: 0, expected: 0 };
  for (const [field, amount] of Object.entries(fields)) {
    current[field] = (current[field] || 0) + amount;
  }
  map.set(key, current);
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

function storeCookies(jar, response) {
  const raw = response.headers.getSetCookie?.() || [];
  for (const line of raw) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
}

async function apiFetch(args, jar, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (jar.size) headers.cookie = cookieHeader(jar);
  if (options.body && !headers['content-type']) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(pathname, args.apiUrl), { ...options, headers });
  storeCookies(jar, response);
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${pathname} failed: ${response.status} ${json?.error || text}`);
  }
  return json;
}

function rewriteUrl(original, args) {
  const parsed = new URL(original);
  if (parsed.protocol === 'https:' && !args.includeTls) return original;
  const protocol = parsed.protocol === 'https:' ? 'https:' : 'http:';
  return `${protocol}//${args.advertiseHost}:${args.receivePort}${parsed.pathname}`;
}

function rewriteImportFiles(set, args) {
  if (!set.files) return null;
  const endpoints = {
    ...set.files.endpoints,
    endpoints: (set.files.endpoints.endpoints || []).map((endpoint) => ({
      ...endpoint,
      url: rewriteUrl(endpoint.url, args),
    })),
  };
  const routers = {
    ...set.files.routers,
    routers: (set.files.routers.routers || []).map((router) => ({
      ...router,
      endpoint_urls: (router.endpoint_urls || []).map((url) => rewriteUrl(url, args)),
    })),
  };
  return { sources: set.files.sources, endpoints, routers };
}

async function ensureStarter(args, jar) {
  const sources = await apiFetch(args, jar, '/api/sources');
  const endpoints = await apiFetch(args, jar, '/api/endpoints');
  const routers = await apiFetch(args, jar, '/api/routers');
  const sourceByName = new Map(sources.map((source) => [source.name, source]));
  const endpointByUrl = new Map(endpoints.map((endpoint) => [endpoint.url, endpoint]));
  const routerByName = new Map(routers.map((router) => [router.name, router]));

  for (const source of [
    { name: 'example-orders', provider: 'generic' },
    { name: 'example-payments', provider: 'stripe' },
  ]) {
    if (!sourceByName.has(source.name)) {
      const created = await apiFetch(args, jar, '/api/sources', {
        method: 'POST',
        body: JSON.stringify(source),
      });
      sourceByName.set(source.name, created);
    }
  }

  const starterEndpoints = [
    { name: 'example-orders', url: rewriteUrl('http://localhost:3001/webhooks/orders', args), events: ['order.*'] },
    { name: 'example-payments', url: rewriteUrl('http://localhost:3001/webhooks/payments', args), events: ['payment_intent.*', 'charge.*'] },
  ];
  for (const endpoint of starterEndpoints) {
    if (![...endpointByUrl.keys()].some((url) => url === endpoint.url || url.endsWith(new URL(endpoint.url).pathname))) {
      const created = await apiFetch(args, jar, '/api/endpoints', {
        method: 'POST',
        body: JSON.stringify({ url: endpoint.url, name: endpoint.name, event_filter: endpoint.events }),
      });
      endpointByUrl.set(endpoint.url, created);
    }
  }

  const latestSources = await apiFetch(args, jar, '/api/sources');
  const latestEndpoints = await apiFetch(args, jar, '/api/endpoints');
  for (const route of [
    { name: 'example-orders', source: 'example-orders', path: '/webhooks/orders' },
    { name: 'example-payments', source: 'example-payments', path: '/webhooks/payments' },
  ]) {
    if (routerByName.has(route.name)) continue;
    const source = latestSources.find((item) => item.name === route.source);
    const endpoint = latestEndpoints.find((item) => {
      try { return new URL(item.url).pathname === route.path; } catch { return false; }
    });
    if (!source || !endpoint) continue;
    await apiFetch(args, jar, '/api/routers', {
      method: 'POST',
      body: JSON.stringify({
        name: route.name,
        source_ids: [source.id],
        endpoint_ids: [endpoint.id],
      }),
    });
  }
}

async function prepareExamples(args, catalog) {
  if (!args.username || !args.password) {
    throw new Error('--prepare needs --username/--password or HOOKRELAY_USERNAME/HOOKRELAY_PASSWORD');
  }
  const jar = new Map();
  await apiFetch(args, jar, '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: args.username, password: args.password }),
  });

  for (const set of catalog) {
    if (set.name === 'starter') {
      await ensureStarter(args, jar);
      continue;
    }
    const files = rewriteImportFiles(set, args);
    for (const [route, payload] of [
      ['/api/sources/import', files.sources],
      ['/api/endpoints/import', files.endpoints],
      ['/api/routers/import', files.routers],
    ]) {
      const result = await apiFetch(args, jar, route, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (result?.skipped) {
        throw new Error(`${route} skipped ${result.skipped}: ${(result.errors || []).join('; ')}`);
      }
    }
  }

  const endpoints = await apiFetch(args, jar, '/api/endpoints');
  const sources = await apiFetch(args, jar, '/api/sources');
  const routers = await apiFetch(args, jar, '/api/routers');
  const wantedPaths = new Set(catalog.flatMap((set) => set.endpoints.map((endpoint) => endpoint.path)));
  const wantedSources = new Set(catalog.flatMap((set) => set.sources.map((source) => source.name)));

  for (const endpoint of endpoints) {
    let pathname;
    try { pathname = new URL(endpoint.url).pathname; } catch { continue; }
    if (!wantedPaths.has(pathname)) continue;
    if (String(endpoint.url).startsWith('https://') && !args.includeTls) continue;
    const nextUrl = rewriteUrl(endpoint.url, args);
    if (nextUrl !== endpoint.url) {
      await apiFetch(args, jar, `/api/endpoints/${endpoint.id}`, {
        method: 'PUT',
        body: JSON.stringify({ url: nextUrl }),
      });
    }
  }

  const defaultRouter = routers.find((router) => router.is_default);
  if (defaultRouter) {
    const sourceIds = new Set(sources.filter((source) => wantedSources.has(source.name)).map((source) => source.id));
    const endpointIds = new Set(
      endpoints
        .filter((endpoint) => {
          try { return wantedPaths.has(new URL(endpoint.url).pathname); } catch { return false; }
        })
        .map((endpoint) => endpoint.id),
    );
    await apiFetch(args, jar, `/api/routers/${defaultRouter.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        source_ids: (defaultRouter.source_ids || []).filter((id) => !sourceIds.has(id)),
        endpoint_ids: (defaultRouter.endpoint_ids || []).filter((id) => !endpointIds.has(id)),
      }),
    });
  }

  console.log(`Prepared ${catalog.map((set) => set.name).join(', ')} -> http://${args.advertiseHost}:${args.receivePort}/webhooks/...`);
}

function startReceiver(args, stats, paths) {
  const allowed = new Set(paths);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', received: stats.received }));
      return;
    }
    if ((req.method === 'POST' || req.method === 'GET') && (allowed.has(url.pathname) || url.pathname.startsWith('/webhooks/'))) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = Object.fromEntries(url.searchParams);
        if (raw) {
          try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
        }
        stats.received += 1;
        bump(stats.byPath, url.pathname, { received: 1 });
        const metas = findMeta(parsed);
        const events = Array.isArray(parsed?.events) ? parsed.events.length : 1;
        stats.receivedEvents += events;
        const matched = metas.filter((meta) => meta.run === stats.run);
        if (matched.length) stats.matched += matched.length;
        else stats.unmatched += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: url.pathname }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve, reject) => {
    server.listen(args.receivePort, args.listenHost, () => resolve(server));
    server.on('error', reject);
  });
}

async function sendOne(args, stats, source, seq) {
  const payload = payloadFor(source.name, seq);
  const tracked = {
    ...payload,
    [META]: { run: stats.run, seq, source: source.name, sent_at: new Date().toISOString() },
  };
  const expected = expectedDeliveries(source.name, payload, args.includeTls);
  stats.sent += 1;
  stats.expected += expected;
  bump(stats.bySource, source.name, { sent: 1, expected });

  const target = new URL(`/webhook/${source.name}`, args.ingestUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.timeoutMs);
  try {
    let response;
    if (source.allowGet) {
      for (const [key, value] of Object.entries(tracked)) {
        if (key === META) {
          target.searchParams.set(`${META}.run`, tracked[META].run);
          target.searchParams.set(`${META}.seq`, String(tracked[META].seq));
          target.searchParams.set(`${META}.source`, tracked[META].source);
        } else {
          target.searchParams.set(key, String(value));
        }
      }
      response = await fetch(target, { method: 'GET', signal: controller.signal });
    } else {
      response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(tracked),
        signal: controller.signal,
      });
    }
    stats.status.set(response.status, (stats.status.get(response.status) || 0) + 1);
    if (response.ok) {
      stats.accepted += 1;
      bump(stats.bySource, source.name, { accepted: 1 });
    } else {
      stats.httpErrors += 1;
      stats.lastError = `${source.name} HTTP ${response.status}`;
    }
  } catch (err) {
    stats.networkErrors += 1;
    stats.lastError = `${source.name}: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    clearTimeout(timer);
  }
}

function report(args, stats, phase, startedAt) {
  const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.001);
  const lines = [
    `EXAMPLE ENDPOINT TEST | ${phase} | run=${stats.run} | elapsed ${elapsed.toFixed(1)}s`,
    `Sent ${stats.sent} | Accepted ${stats.accepted} | Received callbacks ${stats.received} | Received events ${stats.receivedEvents}`,
    `Expected deliveries ${stats.expected} | Matched ${stats.matched} | Unmatched ${stats.unmatched} | Still outstanding ${Math.max(stats.expected - stats.matched, 0)}`,
    `HTTP errors ${stats.httpErrors} | Network errors ${stats.networkErrors}`,
    'Sources:',
    ...[...stats.bySource.entries()].map(([name, row]) =>
      `  ${name}: sent ${row.sent || 0} | accepted ${row.accepted || 0} | expected deliveries ${row.expected || 0}`),
    'Endpoints:',
    ...[...stats.byPath.entries()].map(([name, row]) => `  ${name}: received ${row.received || 0}`),
  ];
  if (stats.status.size) {
    lines.push('HTTP status: ' + [...stats.status.entries()].map(([code, n]) => `${code}=${n}`).join(', '));
  }
  if (stats.lastError) lines.push(`Last error: ${stats.lastError}`);
  const interactive = process.stdout.isTTY && !args.noClear && phase !== 'FINISHED';
  process.stdout.write((interactive ? '\x1b[2J\x1b[H' : '') + lines.join('\n') + '\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (!Number.isFinite(args.rate) || args.rate <= 0) throw new Error('--rate must be positive');
  if (!Number.isInteger(args.receivePort) || args.receivePort < 1) throw new Error('Invalid --receive-port');

  const catalog = await loadCatalog(selectedSets(args.set));
  const sources = catalog.flatMap((set) => set.sources);
  const paths = catalog.flatMap((set) => set.endpoints.filter((endpoint) => args.includeTls || !endpoint.tls).map((endpoint) => endpoint.path));
  const stats = createStats();
  const server = await startReceiver(args, stats, paths);
  console.log(`Receiver listening on http://${args.listenHost}:${args.receivePort} | advertise http://${args.advertiseHost}:${args.receivePort}`);

  if (args.prepare) await prepareExamples(args, catalog);

  const startedAt = Date.now();
  let stop = false;
  const onStop = () => { stop = true; };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  let seq = 0;
  let sourceIndex = 0;
  let lastReport = 0;
  const inflight = new Set();

  try {
    if (!args.receiverOnly) {
      while (!stop) {
        const elapsed = (Date.now() - startedAt) / 1000;
        if (args.duration > 0 && elapsed >= args.duration) break;
        if (args.count > 0 && stats.sent >= args.count) break;
        const due = Math.floor(elapsed * args.rate) + 1;
        while (!stop && stats.sent + inflight.size < due && (args.count === 0 || stats.sent + inflight.size < args.count)) {
          seq += 1;
          const source = sources[sourceIndex % sources.length];
          sourceIndex += 1;
          const task = sendOne(args, stats, source, seq).finally(() => inflight.delete(task));
          inflight.add(task);
        }
        if (Date.now() - lastReport >= 1000) {
          report(args, stats, 'RUNNING', startedAt);
          lastReport = Date.now();
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Promise.allSettled([...inflight]);
    }

    const drainUntil = Date.now() + args.drain * 1000;
    while (Date.now() < drainUntil) {
      if (Date.now() - lastReport >= 1000) {
        report(args, stats, args.receiverOnly ? 'RECEIVING' : 'DRAINING', startedAt);
        lastReport = Date.now();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    report(args, stats, 'FINISHED', startedAt);
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
