const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_FLATTENED_PARAMS = 500;
export const MAX_GET_URL_LENGTH = 8192;

/**
 * Recursively flatten a JSON value into dot-notation `[key, value]` pairs
 * suitable for URL query parameters on outgoing GET webhook requests.
 *
 * Examples:
 * - `{ user: { id: 42 }, tags: ['a', 'b'] }`
 *   -> `[['user.id', '42'], ['tags.0', 'a'], ['tags.1', 'b']]`
 * - Non-object primitives/strings -> `[['value', '...']]` (or `[['body', '...']]`)
 */
export function flattenObjectToQueryParams(
  input: unknown,
  options: { maxParams?: number } = {},
): Array<[string, string]> {
  const maxParams = options.maxParams ?? MAX_FLATTENED_PARAMS;
  const out: Array<[string, string]> = [];

  const push = (key: string, val: string) => {
    if (out.length >= maxParams) {
      throw new Error(`Flattened GET query exceeds maximum of ${maxParams} parameters.`);
    }
    out.push([key, val]);
  };

  const visit = (val: unknown, prefix: string): void => {
    if (val === undefined || val === null) return;

    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      push(prefix || 'value', String(val));
      return;
    }

    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const key = prefix ? `${prefix}.${i}` : String(i);
        visit(val[i], key);
      }
      return;
    }

    if (typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        if (!k || UNSAFE_KEYS.has(k)) continue;
        const key = prefix ? `${prefix}.${k}` : k;
        visit(v, key);
      }
    }
  };

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    try {
      visit(JSON.parse(trimmed), '');
    } catch {
      push('body', input);
    }
  } else {
    visit(input, '');
  }

  return out;
}

/**
 * Append flattened payload query parameters to an endpoint URL while preserving
 * any query parameters already present on `baseUrl`.
 */
export function appendQueryParamsToUrl(
  baseUrl: string,
  params: Array<[string, string]>,
  options: { maxUrlLength?: number } = {},
): string {
  const maxUrlLength = options.maxUrlLength ?? MAX_GET_URL_LENGTH;
  const url = new URL(baseUrl);
  for (const [k, v] of params) {
    url.searchParams.append(k, v);
  }
  const finalUrl = url.toString();
  if (finalUrl.length > maxUrlLength) {
    throw new Error(
      `Outgoing GET URL length (${finalUrl.length}) exceeds maximum of ${maxUrlLength} characters. Use POST for large payloads or filter fields in a Transform Script.`,
    );
  }
  return finalUrl;
}

/**
 * Construct a nested JSON-compatible object from incoming HTTP query parameters
 * (supporting Fastify's `string | string[]` duplicate keys and dot-notation keys).
 * Blocks prototype-polluting segments (`__proto__`, `constructor`, `prototype`).
 */
export function buildPayloadFromQuery(
  query: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!query || typeof query !== 'object') return result;

  for (const [rawKey, rawVal] of Object.entries(query)) {
    const key = rawKey.trim();
    if (!key) continue;
    const parts = key.split('.').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > 12) continue;
    if (parts.some((p) => UNSAFE_KEYS.has(p))) continue;

    // Normalize value (keep arrays for repeated query keys like `?tag=a&tag=b`)
    const value =
      rawVal === undefined
        ? ''
        : Array.isArray(rawVal)
          ? rawVal.map((item) => (item === null || item === undefined ? '' : String(item)))
          : typeof rawVal === 'string' || typeof rawVal === 'number' || typeof rawVal === 'boolean'
            ? rawVal
            : String(rawVal);

    let cur: Record<string, unknown> = result;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const existing = cur[seg];
      if (existing === undefined || existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
        cur[seg] = {};
      }
      cur = cur[seg] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]] = value;
  }

  return result;
}
