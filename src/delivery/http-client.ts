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

function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function parseEndpointHttpSettings(
  input: {
    timeout_ms?: unknown;
    connect_timeout_ms?: unknown;
    allow_insecure_tls?: unknown;
  },
  opts: {
    defaultTimeoutMs: number;
    fallbackConnectMs?: number | null;
    fallbackAllowInsecure?: boolean;
    /** Backup restore clamps out-of-range values. API create/update stays strict. */
    clamp?: boolean;
  },
): { ok: true; value: EndpointHttpSettings } | { ok: false; error: string } {
  const clamp = opts.clamp === true;
  const rangeError = `timeout_ms must be an integer between ${MIN_TOTAL_TIMEOUT_MS} and ${MAX_TOTAL_TIMEOUT_MS}.`;
  const connectError = `connect_timeout_ms must be an integer between ${MIN_CONNECT_TIMEOUT_MS} and ${MAX_CONNECT_TIMEOUT_MS}, and must not exceed timeout_ms.`;

  let timeoutMs: number;
  if (omitted(input.timeout_ms)) {
    timeoutMs = opts.defaultTimeoutMs;
  } else {
    const n = asInt(input.timeout_ms);
    if (n === null || n < MIN_TOTAL_TIMEOUT_MS || n > MAX_TOTAL_TIMEOUT_MS) {
      if (!clamp || n === null) {
        if (n === null && clamp) timeoutMs = opts.defaultTimeoutMs;
        else if (!clamp) return { ok: false, error: rangeError };
        else timeoutMs = clampInt(n as number, MIN_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
      } else {
        timeoutMs = clampInt(n, MIN_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
      }
    } else {
      timeoutMs = n;
    }
  }
  if (timeoutMs < MIN_TOTAL_TIMEOUT_MS || timeoutMs > MAX_TOTAL_TIMEOUT_MS) {
    if (!clamp) return { ok: false, error: rangeError };
    timeoutMs = clampInt(timeoutMs, MIN_TOTAL_TIMEOUT_MS, MAX_TOTAL_TIMEOUT_MS);
  }

  let connectTimeoutMs: number;
  if (omitted(input.connect_timeout_ms)) {
    const fallback = opts.fallbackConnectMs;
    connectTimeoutMs = fallback != null && Number.isInteger(fallback)
      ? fallback
      : defaultConnectTimeoutMs(timeoutMs);
  } else {
    const n = asInt(input.connect_timeout_ms);
    if (n === null || n < MIN_CONNECT_TIMEOUT_MS || n > MAX_CONNECT_TIMEOUT_MS) {
      if (!clamp) return { ok: false, error: connectError };
      connectTimeoutMs = n === null
        ? defaultConnectTimeoutMs(timeoutMs)
        : clampInt(n, MIN_CONNECT_TIMEOUT_MS, Math.min(MAX_CONNECT_TIMEOUT_MS, timeoutMs));
    } else {
      connectTimeoutMs = n;
    }
  }

  if (connectTimeoutMs > timeoutMs) {
    if (!clamp) {
      return {
        ok: false,
        error: `connect_timeout_ms (${connectTimeoutMs}) must be less than or equal to timeout_ms (${timeoutMs}).`,
      };
    }
    connectTimeoutMs = timeoutMs;
  }
  if (connectTimeoutMs < MIN_CONNECT_TIMEOUT_MS) {
    if (!clamp) return { ok: false, error: connectError };
    connectTimeoutMs = Math.min(timeoutMs, MIN_CONNECT_TIMEOUT_MS);
  }

  let allowInsecureTls = opts.fallbackAllowInsecure ?? false;
  if (!omitted(input.allow_insecure_tls)) {
    const raw = input.allow_insecure_tls;
    if (raw === true || raw === 1 || raw === '1' || raw === 'true') allowInsecureTls = true;
    else if (raw === false || raw === 0 || raw === '0' || raw === 'false') allowInsecureTls = false;
    else if (!clamp) return { ok: false, error: 'allow_insecure_tls must be a boolean.' };
    else allowInsecureTls = false;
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
}): Promise<{ statusCode: number; body: string }> {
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
      headers: opts.headers,
      body: opts.method === 'GET' ? undefined : opts.body,
      dispatcher: agent,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const body = await response.text();
    return { statusCode: response.status, body };
  } catch (err) {
    const kind = timeoutKind(err);
    if (kind === 'connect') throw new Error(`Connection timed out after ${opts.connectTimeoutMs}ms`);
    if (kind === 'total') throw new Error(`Timeout after ${opts.timeoutMs}ms`);
    throw new Error(networkMessage(err));
  } finally {
    await agent.close();
  }
}
