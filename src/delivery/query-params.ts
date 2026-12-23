const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_GET_URL_LENGTH = 8192;

/** Extract the raw query string from a request URL, without the leading `?`. */
export function rawQueryFromRequestUrl(url: string | undefined | null): string {
  if (!url) return '';
  const q = url.indexOf('?');
  if (q < 0) return '';
  const hash = url.indexOf('#', q);
  return hash >= 0 ? url.slice(q + 1, hash) : url.slice(q + 1);
}

/**
 * Incoming GET requests often have no body. Use an empty buffer so GET can be
 * stored and forwarded the same way as POST.
 */
export function incomingWebhookBody(method: string, rawBody: Buffer | undefined): Buffer | null {
  if (rawBody) return rawBody;
  if (method === 'GET') return Buffer.alloc(0);
  return null;
}

/** Parse a query string into a transform-friendly map. Repeated keys become arrays. */
export function parseQueryParams(raw: string | undefined | null): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!raw) return out;
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  for (const key of new Set(params.keys())) {
    if (!key) continue;
    const root = key.split('.')[0];
    if (UNSAFE_KEYS.has(key) || UNSAFE_KEYS.has(root)) continue;
    const values = params.getAll(key);
    out[key] = values.length > 1 ? values : (values[0] ?? '');
  }
  return out;
}

/** Serialize a transform query map back into a query string. Strings are treated as raw query text. */
export function serializeQueryParams(query: unknown): string {
  if (query == null) return '';
  if (typeof query === 'string') return query.startsWith('?') ? query.slice(1) : query;
  if (typeof query !== 'object' || Array.isArray(query)) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (!key || UNSAFE_KEYS.has(key) || UNSAFE_KEYS.has(key.split('.')[0])) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(key, item == null ? '' : String(item));
      }
    } else if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  }
  return params.toString();
}

/**
 * Append a raw incoming query string to a destination URL, preserving the
 * original encoding and order. Existing destination query params stay in place.
 */
export function appendRawQueryToUrl(
  baseUrl: string,
  rawQuery: string | undefined | null,
  options: { maxUrlLength?: number } = {},
): string {
  const query = (rawQuery ?? '').replace(/^\?/, '');
  if (!query) return baseUrl;
  const joined = baseUrl.includes('?') ? `${baseUrl}&${query}` : `${baseUrl}?${query}`;
  const maxUrlLength = options.maxUrlLength ?? MAX_GET_URL_LENGTH;
  if (joined.length > maxUrlLength) {
    throw new Error(
      `Outgoing URL length (${joined.length}) exceeds maximum of ${maxUrlLength} characters after forwarding query parameters.`,
    );
  }
  return joined;
}
