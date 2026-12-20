import vm from 'node:vm';

const TRANSFORM_TIMEOUT_MS = 50;
export const MAX_TRANSFORM_SCRIPT_LENGTH = 10_000;

export interface TransformInput {
  body: string;
  headers: Record<string, string>;
  eventType: string | null;
  sourceName: string;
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
  sandbox.payload = wasJson ? JSON.parse(JSON.stringify(parsedPayload)) : parsedPayload;
  sandbox.headers = JSON.parse(JSON.stringify(input.headers));
  sandbox.event_type = input.eventType;
  sandbox.source_name = input.sourceName;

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
