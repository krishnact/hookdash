import vm from 'node:vm';
import type { DeliveryTemplateContext } from './templates.js';

const TRANSFORM_TIMEOUT_MS = 50;
export const MAX_TRANSFORM_SCRIPT_LENGTH = 10_000;

export interface TransformInput {
  body: string;
  headers: Record<string, string>;
  eventType: string | null;
  sourceName: string;
  context?: Partial<DeliveryTemplateContext>;
}

export interface TransformResult {
  body: string;
  headers: Record<string, string>;
  durationMs: number;
  dropped: boolean;
  dropReason?: string;
}

// Defined strictly inside the VM context so no host object references leak.
const TRANSFORM_HELPERS_PREAMBLE = `
const __MISSING__ = Symbol('missing');
function __parsePath(path) {
  if (typeof path !== 'string') return null;
  const trimmed = path.trim();
  if (!trimmed || trimmed.length > 200) return null;
  const norm = trimmed.startsWith('$.') ? trimmed.slice(2) : trimmed;
  const parts = norm.split('.').map(function(s) { return s.trim(); }).filter(function(s) { return s.length > 0; });
  if (parts.length === 0 || parts.length > 12) return null;
  return parts;
}
function getField(path, fallback) {
  const parts = __parsePath(path);
  if (!parts) return fallback;
  let cur = payload;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (cur === null || cur === undefined || typeof cur !== 'object') return fallback;
    if (Array.isArray(cur)) {
      if (!/^\\d+$/.test(seg)) return fallback;
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return fallback;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return fallback;
      cur = cur[seg];
    }
  }
  return cur === undefined ? fallback : cur;
}
function matchField(path, opOrValue, value) {
  const ops = ['eq', 'neq', 'contains', 'exists', 'not_exists', 'gt', 'gte', 'lt', 'lte'];
  let op = 'eq';
  let target = opOrValue;
  if (arguments.length >= 3 || opOrValue === 'exists' || opOrValue === 'not_exists') {
    if (typeof opOrValue === 'string' && ops.indexOf(opOrValue) !== -1) {
      op = opOrValue;
      target = value;
    }
  }
  const actual = getField(path, __MISSING__);
  if (op === 'exists') return actual !== __MISSING__;
  if (op === 'not_exists') return actual === __MISSING__;
  if (actual === __MISSING__ || actual === null) {
    if (op === 'neq') return actual === __MISSING__ ? true : String(target) !== 'null';
    if (op === 'eq') return actual === null && String(target) === 'null';
    return false;
  }
  const aStr = typeof actual === 'string' ? actual : String(actual);
  const tStr = target === undefined || target === null ? '' : String(target);
  if (op === 'eq') return aStr === tStr;
  if (op === 'neq') return aStr !== tStr;
  if (op === 'contains') return aStr.toLowerCase().indexOf(tStr.toLowerCase()) !== -1;
  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    const a = Number(actual);
    const b = Number(target);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (op === 'gt') return a > b;
    if (op === 'gte') return a >= b;
    if (op === 'lt') return a < b;
    return a <= b;
  }
  return false;
}
function __lookupCtx(root, path) {
  const parts = __parsePath(path);
  if (!parts) return undefined;
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!/^\\d+$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
}
function renderTemplate(tpl) {
  if (typeof tpl !== 'string' || tpl.indexOf('{{') === -1) return tpl;
  const root = {
    source: source,
    endpoint: endpoint,
    router: router,
    workspace: workspace,
    request: request,
    event: event,
    delivery: delivery,
    payload: payload,
    headers: headers,
    source_name: source_name,
    event_type: event_type,
    event_id: event ? event.id : undefined,
    endpoint_id: endpoint ? endpoint.id : undefined,
    workspace_slug: workspace ? workspace.slug : undefined,
    delivery_id: delivery ? delivery.id : undefined,
  };
  return tpl.replace(/\\{\\{([^{}]{1,240})\\}\\}/g, function(_, expr) {
    const orIdx = expr.indexOf('||');
    const pathPart = (orIdx >= 0 ? expr.slice(0, orIdx) : expr).trim();
    let fallback = '';
    if (orIdx >= 0) {
      const f = expr.slice(orIdx + 2).trim();
      fallback = ((f.startsWith('"') && f.endsWith('"')) || (f.startsWith("'") && f.endsWith("'"))) ? f.slice(1, -1) : f;
    }
    let val = __lookupCtx(root, pathPart);
    if (val === undefined && pathPart.indexOf('request.headers.') === 0 && request && request.headers) {
      val = request.headers[pathPart.slice(16).toLowerCase()];
    } else if (val === undefined && pathPart.indexOf('headers.') === 0 && headers) {
      val = headers[pathPart.slice(8).toLowerCase()];
    }
    if (val === undefined || val === null || val === '') return fallback;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val);
    try { return JSON.stringify(val); } catch (e) { return String(val); }
  });
}
`;

/**
 * Validate transform script syntax without executing it.
 * Returns null when valid, or an error message string when invalid.
 */
export function validateTransformScript(script: string): string | null {
  if (script.length > MAX_TRANSFORM_SCRIPT_LENGTH) {
    return `transform_script must be ${MAX_TRANSFORM_SCRIPT_LENGTH} characters or fewer.`;
  }
  try {
    new vm.Script(`(function(){\n"use strict";\n${TRANSFORM_HELPERS_PREAMBLE}\n${script}\n})()`);
    return null;
  } catch (err) {
    return `Invalid transform_script syntax: ${(err as Error).message}`;
  }
}

/**
 * Execute a user-defined JavaScript transform script inside an isolated VM context
 * with a strict 50ms timeout.
 *
 * Available variables & helpers:
 * - `payload`, `headers`, `event_type`, `source_name`
 * - `getField(path, fallback?)` — safely read nested JSON payload fields (dot-notation & array indices)
 * - `matchField(path, opOrValue, value?)` — filter using eq, neq, contains, exists, not_exists, gt, gte, lt, lte
 *
 * Return values:
 * - `{ drop: true, reason?: string }` (or `{ skip: true, reason?: string }`) to skip forwarding cleanly
 * - `{ payload, headers }` to replace both payload and headers
 * - Any other non-undefined value to replace the payload
 * - `undefined` to keep the original payload (and any header edits)
 */
export function applyTransform(script: string, input: TransformInput): TransformResult {
  const start = performance.now();

  let parsedPayload: unknown = input.body;
  let wasJson = false;
  try {
    parsedPayload = JSON.parse(input.body);
    wasJson = true;
  } catch {
    parsedPayload = input.body;
  }

  // Deep-clone plain data via JSON so scripts cannot escape through host object references
  const sandbox = Object.create(null) as Record<string, unknown>;
  const safePayload = wasJson ? JSON.parse(JSON.stringify(parsedPayload)) : parsedPayload;
  const safeHeaders = JSON.parse(JSON.stringify(input.headers));
  const incomingCtx = input.context ?? {};

  const safeSource = JSON.parse(
    JSON.stringify(incomingCtx.source ?? { id: null, name: input.sourceName, provider: 'generic' }),
  );
  const safeEndpoint = JSON.parse(
    JSON.stringify(
      incomingCtx.endpoint ?? {
        id: '',
        url: '',
        drain_policy: 'fifo',
        batch_size: null,
        batch_window_ms: null,
      },
    ),
  );
  const safeRouter = JSON.parse(
    JSON.stringify(incomingCtx.router ?? { id: null, name: '' }),
  );
  const safeWorkspace = JSON.parse(
    JSON.stringify(incomingCtx.workspace ?? { id: 'ws_default', slug: 'default' }),
  );
  const safeRequest = JSON.parse(
    JSON.stringify(
      incomingCtx.request ?? {
        headers: safeHeaders,
        content_type: safeHeaders['content-type'] ?? null,
        received_at: null,
        raw_body: input.body,
        signature_valid: null,
      },
    ),
  );
  const safeEvent = JSON.parse(
    JSON.stringify(
      incomingCtx.event ?? {
        id: '',
        type: input.eventType,
        received_at: null,
        content_type: safeHeaders['content-type'] ?? null,
        signature_valid: null,
      },
    ),
  );
  const safeDelivery = JSON.parse(
    JSON.stringify(
      incomingCtx.delivery ?? {
        id: '',
        attempt: 1,
        attempts: 0,
        is_batch: false,
        batch_size: 1,
      },
    ),
  );

  sandbox.payload = safePayload;
  sandbox.headers = safeHeaders;
  sandbox.event_type = input.eventType;
  sandbox.source_name = input.sourceName;
  sandbox.source = safeSource;
  sandbox.endpoint = safeEndpoint;
  sandbox.router = safeRouter;
  sandbox.workspace = safeWorkspace;
  sandbox.request = safeRequest;
  sandbox.event = safeEvent;
  sandbox.delivery = safeDelivery;
  sandbox.context = {
    source: safeSource,
    endpoint: safeEndpoint,
    router: safeRouter,
    workspace: safeWorkspace,
    request: safeRequest,
    event: safeEvent,
    delivery: safeDelivery,
    payload: safePayload,
    headers: safeHeaders,
  };

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  const compiled = new vm.Script(
    `(function(){\n"use strict";\n${TRANSFORM_HELPERS_PREAMBLE}\n${script}\n})()`,
  );
  const result = compiled.runInContext(context, { timeout: TRANSFORM_TIMEOUT_MS });

  // Support dropping/filtering an event cleanly without failing or retrying
  if (
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    ((result as { drop?: unknown }).drop === true || (result as { skip?: unknown }).skip === true)
  ) {
    const rawReason = (result as { reason?: unknown }).reason;
    return {
      body: input.body,
      headers: input.headers,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
      dropped: true,
      dropReason:
        typeof rawReason === 'string' && rawReason.trim().length > 0
          ? rawReason.trim().slice(0, 500)
          : undefined,
    };
  }

  let nextHeaders: Record<string, string> = input.headers;
  let nextPayload: unknown = wasJson ? parsedPayload : input.body;

  // Read header mutations made inside the script safely
  if (sandbox.headers && typeof sandbox.headers === 'object' && !Array.isArray(sandbox.headers)) {
    const rawHeaders = JSON.parse(JSON.stringify(sandbox.headers)) as Record<string, unknown>;
    nextHeaders = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined && v !== null) {
        nextHeaders[k.toLowerCase()] = String(v);
      }
    }
  }

  if (result !== undefined) {
    if (
      result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      ('payload' in result || 'headers' in result) &&
      Object.keys(result).every((k) => k === 'payload' || k === 'headers')
    ) {
      const wrapped = result as { payload?: unknown; headers?: Record<string, unknown> };
      if ('payload' in wrapped) {
        nextPayload = wrapped.payload;
      }
      if (wrapped.headers && typeof wrapped.headers === 'object' && !Array.isArray(wrapped.headers)) {
        const cleaned = JSON.parse(JSON.stringify(wrapped.headers)) as Record<string, unknown>;
        nextHeaders = {};
        for (const [k, v] of Object.entries(cleaned)) {
          if (v !== undefined && v !== null) {
            nextHeaders[k.toLowerCase()] = String(v);
          }
        }
      }
    } else {
      nextPayload = result;
    }
  }

  const nextBody =
    typeof nextPayload === 'string' && !wasJson && result === undefined
      ? nextPayload
      : JSON.stringify(nextPayload);

  // If JSON output differs from original non-JSON, ensure content-type is JSON
  if (typeof nextPayload !== 'string' && !nextHeaders['content-type']) {
    nextHeaders['content-type'] = 'application/json';
  }

  return {
    body: nextBody,
    headers: nextHeaders,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    dropped: false,
  };
}
