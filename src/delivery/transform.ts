import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import type { DeliveryTemplateContext } from './templates.js';
import { parseQueryParams, serializeQueryParams } from './query-params.js';
import {
  getIsolatedTransformAdapter,
  resolveEffectiveTransformMode,
  runInOrganizationVmPool,
} from './transform-runner.js';
import type { TransformSandboxMode } from '../organizations.js';

const TRANSFORM_TIMEOUT_MS = 50;
export const MAX_TRANSFORM_SCRIPT_LENGTH = 10_000;
const require = createRequire(import.meta.url);
let cachedLodashScript: vm.Script | null = null;
let cachedDayjsScript: vm.Script | null = null;
let cachedLibraryAliasesScript: vm.Script | null = null;

function getLodashScript(): vm.Script {
  if (!cachedLodashScript) {
    const lodashSource = readFileSync(require.resolve('lodash/lodash.js'), 'utf8');
    // Lodash probes the global with Function(), which the transform VM intentionally disables.
    const sandboxLodashSource = lodashSource.replace("Function('return this')()", 'globalThis');
    if (sandboxLodashSource === lodashSource) {
      throw new Error('The installed Lodash distribution is incompatible with the transform sandbox.');
    }
    cachedLodashScript = new vm.Script(sandboxLodashSource, { filename: 'lodash.js' });
  }
  return cachedLodashScript;
}

function getLibraryAliasesScript(): vm.Script {
  if (!cachedLibraryAliasesScript) {
    cachedLibraryAliasesScript = new vm.Script('globalThis.lodash = globalThis._;');
  }
  return cachedLibraryAliasesScript;
}

function getDayjsScript(): vm.Script {
  if (!cachedDayjsScript) {
    cachedDayjsScript = new vm.Script(readFileSync(require.resolve('dayjs'), 'utf8'), { filename: 'dayjs.min.js' });
  }
  return cachedDayjsScript;
}

function stripCommentsAndQuotedStrings(script: string): string {
  return script.replace(
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g,
    ' ',
  );
}

export function scriptReferencesIdentifier(script: string, pattern: RegExp): boolean {
  return pattern.test(stripCommentsAndQuotedStrings(script));
}
const TRANSFORM_CACHE_MAX_ENTRIES = 256;

const transformCache = new Map<string, vm.Script>();
let transformCacheHits = 0;
let transformCacheMisses = 0;
let transformCacheEvictions = 0;
let transformCacheInvalidations = 0;

export interface TransformCacheStats {
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  invalidations: number;
  maxEntries: number;
}

function compiledTransformSource(script: string): string {
  return `(function(){\n"use strict";\n${TRANSFORM_HELPERS_PREAMBLE}\n${script}\n})()`;
}

function transformCacheKey(script: string): string {
  return createHash('sha256').update(compiledTransformSource(script)).digest('hex');
}

function compileTransformScript(script: string): vm.Script {
  const key = transformCacheKey(script);
  const cached = transformCache.get(key);
  if (cached) {
    transformCache.delete(key);
    transformCache.set(key, cached);
    transformCacheHits++;
    return cached;
  }

  transformCacheMisses++;
  const compiled = new vm.Script(compiledTransformSource(script));
  transformCache.set(key, compiled);
  if (transformCache.size > TRANSFORM_CACHE_MAX_ENTRIES) {
    const oldestKey = transformCache.keys().next().value as string | undefined;
    if (oldestKey) {
      transformCache.delete(oldestKey);
      transformCacheEvictions++;
    }
  }
  return compiled;
}

export function invalidateTransformScript(script: string | null | undefined): void {
  if (typeof script !== 'string' || script.length === 0) return;
  const key = transformCacheKey(script);
  if (transformCache.delete(key)) transformCacheInvalidations++;
}

export function invalidateTransformCache(): void {
  const size = transformCache.size;
  transformCache.clear();
  if (size > 0) transformCacheInvalidations += size;
}

export function getTransformCacheStats(): TransformCacheStats {
  return {
    entries: transformCache.size,
    hits: transformCacheHits,
    misses: transformCacheMisses,
    evictions: transformCacheEvictions,
    invalidations: transformCacheInvalidations,
    maxEntries: TRANSFORM_CACHE_MAX_ENTRIES,
  };
}

export interface TransformInput {
  body: string;
  headers: Record<string, string>;
  query?: string;
  eventType: string | null;
  sourceName: string;
  context?: Partial<DeliveryTemplateContext>;
  organizationId?: string;
  transformMode?: TransformSandboxMode | null;
}

export interface TransformDecisions {
  drop: boolean;
  reason?: string;
  include_endpoints?: string[];
  exclude_endpoints?: string[];
  delay_ms?: number;
  max_retries?: number;
  defer_until?: string;
  dedupe_key?: string;
  dedupe_window_ms?: number;
  endpoint_urls?: Record<string, string>;
}

export interface TransformResult {
  body: string;
  headers: Record<string, string>;
  query: string;
  durationMs: number;
  dropped: boolean;
  dropReason?: string;
  decisions: TransformDecisions;
}

const MAX_DEDUPE_WINDOW_MS = 7 * 86_400_000;
const DEFAULT_DEDUPE_WINDOW_MS = 86_400_000;

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0 && item.length <= 500)
    .slice(0, 100);
  return items.length > 0 ? [...new Set(items)] : undefined;
}

function asEndpointUrlMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value)
    .filter(([id, url]) => id.length > 0 && id.length <= 200 && typeof url === 'string')
    .slice(0, 100)
    .map(([id, url]) => [id, (url as string).trim()] as const)
    .filter(([, url]) => url.length > 0);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function validateDynamicEndpointUrl(rawUrl: string): string {
  if (rawUrl.length > 2048) throw new Error('Dynamic endpoint URL must be 2048 characters or fewer.');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Dynamic endpoint URL must be an absolute HTTP or HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error('Dynamic endpoint URL must use HTTP or HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Dynamic endpoint URL must not contain credentials.');
  }
  return parsed.toString();
}

export function resolveDynamicEndpointUrl(
  decisions: TransformDecisions,
  endpointId: string,
  dynamic: boolean,
  authenticated: boolean,
): string | undefined {
  const requestedUrl = decisions.endpoint_urls?.[endpointId];
  if (requestedUrl === undefined) return undefined;
  if (!dynamic) throw new Error(`Endpoint "${endpointId}" is not marked dynamic.`);
  if (!authenticated) {
    throw new Error('Dynamic endpoint URLs require an authenticated source (valid token or signature).');
  }
  return validateDynamicEndpointUrl(requestedUrl);
}

function asBoundedInt(value: unknown, min: number, max: number): number | undefined {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(num)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

export function parseTransformDecisions(raw: unknown): TransformDecisions {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const drop = source.drop === true;
  const rawReason = typeof source.reason === 'string' ? source.reason : undefined;
  const reason =
    typeof rawReason === 'string' && rawReason.trim().length > 0 ? rawReason.trim().slice(0, 500) : undefined;
  const deferUntilRaw = typeof source.defer_until === 'string' ? source.defer_until.trim() : '';
  const deferUntilMs = deferUntilRaw ? Date.parse(deferUntilRaw) : NaN;
  const dedupeKey =
    typeof source.dedupe_key === 'string' && source.dedupe_key.trim()
      ? source.dedupe_key.trim().slice(0, 500)
      : undefined;

  return {
    drop,
    reason,
    include_endpoints: asStringList(source.include_endpoints),
    exclude_endpoints: asStringList(source.exclude_endpoints),
    delay_ms: asBoundedInt(source.delay_ms, 0, 86_400_000),
    max_retries: asBoundedInt(source.max_retries, 0, 50),
    defer_until: Number.isFinite(deferUntilMs) ? new Date(deferUntilMs).toISOString() : undefined,
    dedupe_key: dedupeKey,
    dedupe_window_ms: dedupeKey
      ? (asBoundedInt(source.dedupe_window_ms, 1_000, MAX_DEDUPE_WINDOW_MS) ?? DEFAULT_DEDUPE_WINDOW_MS)
      : undefined,
    endpoint_urls: asEndpointUrlMap(source.endpoint_urls),
  };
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
    compileTransformScript(script);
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
 * - `payload`, `headers`, `query`, `query_string`, `event_type`, `source_name`
 * - `lodash` (also available as `_`) — Lodash utility functions
 * - `dayjs` — date parsing, formatting, and manipulation
 * - `getField(path, fallback?)` — safely read nested JSON payload fields (dot-notation & array indices)
 * - `matchField(path, opOrValue, value?)` — filter using eq, neq, contains, exists, not_exists, gt, gte, lt, lte
 *
 * Return value:
 * - `{ payload, headers?, query?, query_string?, decisions? }`
 *
 * Drop with `decisions.drop`. Router `decisions` may also include
 * include_endpoints, exclude_endpoints, delay_ms, max_retries, defer_until,
 * dedupe_key, and endpoint_urls (an endpoint ID to absolute HTTP(S) URL map).
 * URL overrides are honored only for endpoints marked dynamic and events
 * authenticated with a source token or valid signature.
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
  const originalQuery = input.query ?? '';
  const safeQuery = parseQueryParams(originalQuery);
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
        dynamic: false,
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
  sandbox.query = JSON.parse(JSON.stringify(safeQuery));
  sandbox.query_string = originalQuery;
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
    query: sandbox.query,
    query_string: originalQuery,
  };

  const effectiveMode = resolveEffectiveTransformMode(input.transformMode);
  if (effectiveMode === 'disabled') {
    throw new Error('Custom JavaScript transforms are disabled for this organization.');
  }

  const needsLodash = scriptReferencesIdentifier(script, /\b(?:lodash|_)\b/);
  const needsDayjs = scriptReferencesIdentifier(script, /\bdayjs\b/);
  const compiled = compileTransformScript(script);

  let result: unknown;
  if (effectiveMode === 'isolated') {
    const adapter = getIsolatedTransformAdapter();
    if (!adapter) {
      throw new Error(
        'Transform sandbox mode is set to "isolated", but no isolated transform adapter is registered.',
      );
    }
    result = adapter.run(script, sandbox, TRANSFORM_TIMEOUT_MS);
  } else if (effectiveMode === 'vm-pool' && input.organizationId) {
    result = runInOrganizationVmPool({
      organizationId: input.organizationId,
      script: compiled,
      timeoutMs: TRANSFORM_TIMEOUT_MS,
      globals: sandbox,
      needsLodash,
      needsDayjs,
      initLibraries: (ctx) => {
        if (needsLodash) {
          getLodashScript().runInContext(ctx, { timeout: 1000 });
          getLibraryAliasesScript().runInContext(ctx, { timeout: TRANSFORM_TIMEOUT_MS });
        }
        if (needsDayjs) {
          getDayjsScript().runInContext(ctx, { timeout: 1000 });
        }
        return { hasLodash: needsLodash, hasDayjs: needsDayjs };
      },
    });
  } else {
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    if (needsLodash) {
      getLodashScript().runInContext(context, { timeout: 1000 });
      getLibraryAliasesScript().runInContext(context, { timeout: TRANSFORM_TIMEOUT_MS });
    }
    if (needsDayjs) {
      getDayjsScript().runInContext(context, { timeout: 1000 });
    }
    result = compiled.runInContext(context, { timeout: TRANSFORM_TIMEOUT_MS });
  }

  const resultObject =
    result !== null && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : null;
  if (
    !resultObject ||
    !('payload' in resultObject || 'headers' in resultObject || 'query' in resultObject || 'query_string' in resultObject || 'decisions' in resultObject)
  ) {
    throw new Error('Transform must return { payload, headers?, query?, query_string?, decisions? }');
  }

  const decisions = parseTransformDecisions(
    resultObject.decisions && typeof resultObject.decisions === 'object' && !Array.isArray(resultObject.decisions)
      ? resultObject.decisions
      : undefined,
  );

  if (decisions.drop) {
    return {
      body: input.body,
      headers: input.headers,
      durationMs: Math.round((performance.now() - start) * 100) / 100,
      dropped: true,
      dropReason: decisions.reason,
      decisions,
      query: originalQuery,
    };
  }

  let nextHeaders: Record<string, string> = input.headers;
  let nextPayload: unknown = wasJson ? parsedPayload : input.body;
  let nextQuery = originalQuery;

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

  if (sandbox.query && typeof sandbox.query === 'object') {
    const mutatedQuery = JSON.parse(JSON.stringify(sandbox.query));
    if (JSON.stringify(mutatedQuery) !== JSON.stringify(safeQuery)) {
      nextQuery = serializeQueryParams(mutatedQuery);
    }
  }
  if (typeof sandbox.query_string === 'string' && sandbox.query_string !== originalQuery) {
    nextQuery = sandbox.query_string.startsWith('?') ? sandbox.query_string.slice(1) : sandbox.query_string;
  }

  if ('payload' in resultObject) {
    nextPayload = resultObject.payload;
  }
  if (resultObject.headers && typeof resultObject.headers === 'object' && !Array.isArray(resultObject.headers)) {
    const cleaned = JSON.parse(JSON.stringify(resultObject.headers)) as Record<string, unknown>;
    nextHeaders = {};
    for (const [k, v] of Object.entries(cleaned)) {
      if (v !== undefined && v !== null) {
        nextHeaders[k.toLowerCase()] = String(v);
      }
    }
  }
  if ('query_string' in resultObject && typeof resultObject.query_string === 'string') {
    nextQuery = resultObject.query_string.startsWith('?')
      ? resultObject.query_string.slice(1)
      : resultObject.query_string;
  } else if ('query' in resultObject) {
    nextQuery = serializeQueryParams(resultObject.query);
  }

  const nextBody =
    typeof nextPayload === 'string' && !wasJson && !('payload' in resultObject)
      ? nextPayload
      : JSON.stringify(nextPayload);

  // If JSON output differs from original non-JSON, ensure content-type is JSON
  if (typeof nextPayload !== 'string' && !nextHeaders['content-type']) {
    nextHeaders['content-type'] = 'application/json';
  }

  return {
    body: nextBody,
    headers: nextHeaders,
    query: nextQuery,
    durationMs: Math.round((performance.now() - start) * 100) / 100,
    dropped: false,
    decisions,
  };
}
