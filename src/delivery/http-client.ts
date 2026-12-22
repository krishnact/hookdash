import { Agent, fetch as undiciFetch } from 'undici';

export const MIN_TOTAL_TIMEOUT_MS = 1_000;
export const MAX_TOTAL_TIMEOUT_MS = 120_000;
export const MIN_CONNECT_TIMEOUT_MS = 100;
export const MAX_CONNECT_TIMEOUT_MS = 120_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export interface EndpointHttpSettings {
  timeoutMs: number;
  connectTimeoutMs: number;
  allowInsecureTls: boolean;
}

export function defaultConnectTimeoutMs(totalTimeoutMs: number): number {
  return Math.min(DEFAULT_CONNECT_TIMEOUT_MS, totalTimeoutMs);
}

function omitted(raw: unknown): boolean {
  return raw === undefined || raw === null || raw === '';
}

function asInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

export function parseEndpointHttpSettings(
  input: {
    timeout_ms?: unknown;
    connect_timeout_ms?: unknown;
    allow_insecure_tls?: unknown;
  },
  opts: {
    defaultTimeoutMs: number;
  },
): { ok: true; value: EndpointHttpSettings } | { ok: false; error: string } {
  const rangeError = `timeout_ms must be an integer between ${MIN_TOTAL_TIMEOUT_MS} and ${MAX_TOTAL_TIMEOUT_MS}.`;
  const connectError = `connect_timeout_ms must be an integer between ${MIN_CONNECT_TIMEOUT_MS} and ${MAX_CONNECT_TIMEOUT_MS}, and must not exceed timeout_ms.`;

  let timeoutMs: number;
  if (omitted(input.timeout_ms)) {
    timeoutMs = opts.defaultTimeoutMs;
  } else {
    const n = asInt(input.timeout_ms);
    if (n === null || n < MIN_TOTAL_TIMEOUT_MS || n > MAX_TOTAL_TIMEOUT_MS) {
      return { ok: false, error: rangeError };
    }
    timeoutMs = n;
  }
  if (timeoutMs < MIN_TOTAL_TIMEOUT_MS || timeoutMs > MAX_TOTAL_TIMEOUT_MS) {
    return { ok: false, error: rangeError };
  }

  let connectTimeoutMs: number;
  if (omitted(input.connect_timeout_ms)) {
    connectTimeoutMs = defaultConnectTimeoutMs(timeoutMs);
  } else {
    const n = asInt(input.connect_timeout_ms);
    if (n === null || n < MIN_CONNECT_TIMEOUT_MS || n > MAX_CONNECT_TIMEOUT_MS) {
      return { ok: false, error: connectError };
    }
    connectTimeoutMs = n;
  }

  if (connectTimeoutMs > timeoutMs) {
    return {
      ok: false,
      error: `connect_timeout_ms (${connectTimeoutMs}) must be less than or equal to timeout_ms (${timeoutMs}).`,
    };
  }
  if (connectTimeoutMs < MIN_CONNECT_TIMEOUT_MS) {
    return { ok: false, error: connectError };
  }

  let allowInsecureTls = false;
  if (!omitted(input.allow_insecure_tls)) {
    const raw = input.allow_insecure_tls;
    if (raw === true || raw === 1 || raw === '1' || raw === 'true') allowInsecureTls = true;
    else if (raw === false || raw === 0 || raw === '0' || raw === 'false') allowInsecureTls = false;
    else return { ok: false, error: 'allow_insecure_tls must be a boolean.' };
  }

  return { ok: true, value: { timeoutMs, connectTimeoutMs, allowInsecureTls } };
}

interface ErrLike {
  name?: string;
  code?: string;
  message?: string;
  cause?: unknown;
}

function errorChain(err: unknown): ErrLike[] {
  const out: ErrLike[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
    out.push(cur as ErrLike);
    cur = (cur as ErrLike).cause;
  }
  return out;
}

function timeoutKind(err: unknown): 'connect' | 'total' | null {
  for (const item of errorChain(err)) {
    const code = item.code || '';
    const name = item.name || '';
    if (code === 'UND_ERR_CONNECT_TIMEOUT' || name === 'ConnectTimeoutError') return 'connect';
    if (
      code === 'UND_ERR_HEADERS_TIMEOUT'
      || code === 'UND_ERR_BODY_TIMEOUT'
      || code === 'UND_ERR_ABORTED'
      || name === 'HeadersTimeoutError'
      || name === 'BodyTimeoutError'
      || name === 'TimeoutError'
      || name === 'AbortError'
    ) {
      return 'total';
    }
  }
  return null;
}

function networkMessage(err: unknown): string {
  const messages = errorChain(err).map((item) => item.message).filter((m): m is string => Boolean(m));
  const specific = messages.find((m) => !/^fetch failed$/i.test(m));
  return specific || messages[0] || 'Network error';
}

/** Hop-by-hop and framing headers undici refuses to send, plus ones the destination must not inherit. */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'expect',
]);

export function sanitizeDeliveryHeaders(headers: Record<string, string>): Record<string, string> {
  const namedByConnection = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'connection' || typeof value !== 'string') continue;
    for (const part of value.split(',')) {
      const name = part.trim().toLowerCase();
      if (name) namedByConnection.add(name);
    }
  }

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || namedByConnection.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * One outbound delivery attempt. `timeoutMs` bounds the whole HTTP call,
 * including connect. `connectTimeoutMs` bounds only the TCP/TLS handshake.
 * Transform time is not included.
 */
export async function deliverHttp(opts: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  connectTimeoutMs: number;
  allowInsecureTls: boolean;
}): Promise<{ statusCode: number; body: string; headers: Record<string, string> }> {
  const agent = new Agent({
    connectTimeout: opts.connectTimeoutMs,
    headersTimeout: opts.timeoutMs,
    bodyTimeout: opts.timeoutMs,
    connect: {
      rejectUnauthorized: !opts.allowInsecureTls,
    },
  });
  try {
    const response = await undiciFetch(opts.url, {
      method: opts.method,
      headers: sanitizeDeliveryHeaders(opts.headers),
      body: opts.method === 'GET' ? undefined : opts.body,
      dispatcher: agent,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const body = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { statusCode: response.status, body, headers };
  } catch (err) {
    const kind = timeoutKind(err);
    if (kind === 'connect') throw new Error(`Connection timed out after ${opts.connectTimeoutMs}ms`);
    if (kind === 'total') throw new Error(`Timeout after ${opts.timeoutMs}ms`);
    throw new Error(networkMessage(err));
  } finally {
    await agent.close();
  }
}
