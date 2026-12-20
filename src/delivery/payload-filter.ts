export const PAYLOAD_FILTER_OPS = [
  'eq',
  'neq',
  'contains',
  'exists',
  'not_exists',
  'gt',
  'gte',
  'lt',
  'lte',
] as const;

export type PayloadFieldOp = (typeof PAYLOAD_FILTER_OPS)[number];

export interface PayloadFieldFilter {
  path: string;
  op: PayloadFieldOp;
  value?: string;
}

const MAX_PATH_LENGTH = 200;
const MAX_PATH_SEGMENTS = 12;

export function parsePathSegments(path: string): string[] | null {
  const trimmed = path.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return null;
  // Support leading "$." JSONPath-style prefix optionally
  const normalized = trimmed.startsWith('$.') ? trimmed.slice(2) : trimmed;
  const segments = normalized
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (segments.length === 0 || segments.length > MAX_PATH_SEGMENTS) return null;
  return segments;
}

export function isPayloadFieldOp(value: string): value is PayloadFieldOp {
  return (PAYLOAD_FILTER_OPS as readonly string[]).includes(value);
}

/**
 * Safely read a nested field from a JSON payload using dot-notation
 * (supports object keys and numeric array indices, e.g. "items.0.sku").
 */
export function getPayloadField(payload: unknown, path: string, fallback?: unknown): unknown {
  const segments = parsePathSegments(path);
  if (!segments) return fallback;

  let current: unknown = payload;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return fallback;
    }
    if (Array.isArray(current)) {
      const idx = /^\d+$/.test(seg) ? Number.parseInt(seg, 10) : -1;
      if (idx < 0 || idx >= current.length) return fallback;
      current = current[idx];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, seg)) {
        return fallback;
      }
      current = record[seg];
    }
  }
  return current === undefined ? fallback : current;
}

/**
 * Evaluate a single payload field filter rule against a parsed JSON value.
 */
export function matchesPayloadFilter(payload: unknown, rule: PayloadFieldFilter): boolean {
  const sentinel = Symbol('missing');
  const actual = getPayloadField(payload, rule.path, sentinel);

  if (rule.op === 'exists') return actual !== sentinel;
  if (rule.op === 'not_exists') return actual === sentinel;
  if (actual === sentinel || actual === null) {
    if (rule.op === 'neq') return actual === sentinel ? true : rule.value !== 'null';
    if (rule.op === 'eq') return actual === null && rule.value === 'null';
    return false;
  }

  const target = rule.value ?? '';
  const actualStr = typeof actual === 'string' ? actual : String(actual);

  switch (rule.op) {
    case 'eq':
      return actualStr === target;
    case 'neq':
      return actualStr !== target;
    case 'contains':
      return actualStr.toLowerCase().includes(target.toLowerCase());
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = Number(actual);
      const b = Number(target);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (rule.op === 'gt') return a > b;
      if (rule.op === 'gte') return a >= b;
      if (rule.op === 'lt') return a < b;
      return a <= b;
    }
    default:
      return false;
  }
}

/**
 * Normalize payload filters from either query params (flat or JSON array) or API body arrays.
 */
export function normalizePayloadFilters(input: {
  payload_filter?: unknown;
  payload_path?: string;
  payload_op?: string;
  payload_value?: string;
}): PayloadFieldFilter[] {
  const out: PayloadFieldFilter[] = [];

  const pushRule = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as { path?: unknown; op?: unknown; value?: unknown };
    if (typeof r.path !== 'string' || !parsePathSegments(r.path)) return;
    const opStr = typeof r.op === 'string' && isPayloadFieldOp(r.op) ? r.op : 'eq';
    const valStr = r.value === undefined || r.value === null ? '' : String(r.value);
    if (opStr !== 'exists' && opStr !== 'not_exists' && valStr.length === 0) return;
    out.push({
      path: r.path.trim(),
      op: opStr,
      value: opStr === 'exists' || opStr === 'not_exists' ? undefined : valStr,
    });
  };

  if (Array.isArray(input.payload_filter)) {
    for (const item of input.payload_filter) pushRule(item);
  } else if (typeof input.payload_filter === 'string' && input.payload_filter.trim()) {
    try {
      const parsed = JSON.parse(input.payload_filter);
      if (Array.isArray(parsed)) {
        for (const item of parsed) pushRule(item);
      } else {
        pushRule(parsed);
      }
    } catch {
      // Ignore malformed filter JSON
    }
  }

  if (typeof input.payload_path === 'string' && input.payload_path.trim()) {
    pushRule({
      path: input.payload_path,
      op: input.payload_op ?? 'eq',
      value: input.payload_value ?? '',
    });
  }

  return out;
}
