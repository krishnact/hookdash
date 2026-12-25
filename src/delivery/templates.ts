export interface DeliveryTemplateContext {
  source: {
    id: string | null;
    name: string;
    provider: string;
  };
  endpoint: {
    id: string;
    url: string;
    drain_policy: string;
    batch_size: number | null;
    batch_window_ms: number | null;
    dynamic?: boolean;
  };
  router: {
    id: string | null;
    name: string;
    endpoints?: Array<{ id: string; name: string | null; url: string; dynamic?: boolean }>;
  };
  workspace: {
    id: string;
    slug: string;
  };
  request: {
    headers: Record<string, string>;
    content_type: string | null;
    received_at: string | null;
    raw_body: string;
    query: string;
    signature_valid: boolean | null;
  };
  event: {
    id: string;
    type: string | null;
    received_at: string | null;
    content_type: string | null;
    signature_valid: boolean | null;
  };
  delivery: {
    id: string;
    attempt: number;
    attempts: number;
    is_batch: boolean;
    batch_size: number;
  };
  payload: unknown;
  headers: Record<string, string>;
}

const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PATH_DEPTH = 12;
const TEMPLATE_EXPR_REGEX = /\{\{([^{}]{1,240})\}\}/g;

/**
 * Safely look up a dot-notation path (supporting array indices) on a plain data tree.
 * Returns `undefined` when missing or when hitting unsafe prototype keys.
 */
export function lookupContextPath(root: unknown, rawPath: string): unknown {
  if (typeof rawPath !== 'string') return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const norm = trimmed.startsWith('$.') ? trimmed.slice(2) : trimmed;
  const parts = norm
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0 || parts.length > MAX_PATH_DEPTH) return undefined;

  let cur: unknown = root;
  for (const seg of parts) {
    if (UNSAFE_SEGMENTS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      const idx = Number(seg);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

function parseFallbackLiteral(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stringifyTemplateValue(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

/**
 * Safely interpolate `{{path}}` and `{{path || "fallback"}}` expressions against
 * a delivery context without using `eval` or `Function`.
 *
 * Convenience top-level aliases:
 * - `source_name` -> `source.name`
 * - `event_type` -> `event.type`
 * - `event_id` -> `event.id`
 * - `endpoint_id` -> `endpoint.id`
 * - `workspace_slug` -> `workspace.slug`
 * - `delivery_id` -> `delivery.id`
 */
export function renderTemplate(
  template: string,
  ctx: Partial<DeliveryTemplateContext>,
): string {
  if (!template || !template.includes('{{')) return template;

  const lookupRoot: Record<string, unknown> = {
    source: ctx.source ?? {},
    endpoint: ctx.endpoint ?? {},
    router: ctx.router ?? {},
    workspace: ctx.workspace ?? {},
    request: ctx.request ?? {},
    event: ctx.event ?? {},
    delivery: ctx.delivery ?? {},
    payload: ctx.payload,
    headers: ctx.headers ?? ctx.request?.headers ?? {},
    // Convenient flat aliases
    source_name: ctx.source?.name,
    router_name: ctx.router?.name,
    event_type: ctx.event?.type,
    event_id: ctx.event?.id,
    endpoint_id: ctx.endpoint?.id,
    workspace_slug: ctx.workspace?.slug,
    delivery_id: ctx.delivery?.id,
  };

  return template.replace(TEMPLATE_EXPR_REGEX, (_match, rawExpr: string) => {
    const orIdx = rawExpr.indexOf('||');
    const pathPart = (orIdx >= 0 ? rawExpr.slice(0, orIdx) : rawExpr).trim();
    const fallbackPart = orIdx >= 0 ? parseFallbackLiteral(rawExpr.slice(orIdx + 2)) : '';

    // Allow header lookups with hyphens e.g. `request.headers.x-github-event`
    let val = lookupContextPath(lookupRoot, pathPart);
    if (val === undefined && pathPart.startsWith('request.headers.')) {
      const hdrKey = pathPart.slice('request.headers.'.length).toLowerCase();
      val = ctx.request?.headers?.[hdrKey];
    } else if (val === undefined && pathPart.startsWith('headers.')) {
      const hdrKey = pathPart.slice('headers.'.length).toLowerCase();
      const hdrs = ctx.headers ?? ctx.request?.headers;
      val = hdrs?.[hdrKey];
    }

    if (val === undefined || val === null || val === '') {
      return fallbackPart;
    }
    return stringifyTemplateValue(val);
  });
}

/**
 * Resolve `{{...}}` templates across a Custom Headers JSON object.
 * - Normalizes header keys to lowercase so custom headers cleanly override incoming headers.
 * - Strips CR/LF characters from resolved header values to prevent header injection.
 * - Omits a header if it contained a template expression and resolved to an empty string.
 */
export function renderHeadersTemplate(
  rawHeaders: Record<string, unknown> | null | undefined,
  ctx: Partial<DeliveryTemplateContext>,
): Record<string, string> {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return {};
  }
  const resolved: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(rawHeaders)) {
    const lowerKey = key.trim().toLowerCase();
    if (!lowerKey || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    const hasTemplate = strVal.includes('{{');
    const rendered = hasTemplate ? renderTemplate(strVal, ctx) : strVal;
    const sanitized = rendered.replace(/[\r\n]+/g, ' ');
    if (hasTemplate && sanitized.trim() === '') {
      continue;
    }
    resolved[lowerKey] = sanitized;
  }
  return resolved;
}

export function buildDeliveryContext(input: {
  source?: Partial<DeliveryTemplateContext['source']>;
  endpoint?: Partial<DeliveryTemplateContext['endpoint']>;
  router?: Partial<DeliveryTemplateContext['router']>;
  workspace?: Partial<DeliveryTemplateContext['workspace']>;
  requestHeaders?: Record<string, string>;
  rawBody?: string;
  query?: string;
  contentType?: string | null;
  receivedAt?: string | Date | null;
  signatureValid?: number | boolean | null;
  eventId?: string;
  eventType?: string | null;
  deliveryId?: string;
  attempts?: number;
  isBatch?: boolean;
  batchSize?: number;
}): DeliveryTemplateContext {
  const receivedAt =
    input.receivedAt instanceof Date
      ? input.receivedAt.toISOString()
      : input.receivedAt ?? null;
  const sigValid =
    input.signatureValid === null || input.signatureValid === undefined
      ? null
      : typeof input.signatureValid === 'boolean'
        ? input.signatureValid
        : Number(input.signatureValid) === 1;
  const rawBody = input.rawBody ?? '';
  let payload: unknown = rawBody;
  if (rawBody) {
    try {
      payload = JSON.parse(rawBody);
    } catch {
      payload = rawBody;
    }
  }
  const headers = input.requestHeaders ? { ...input.requestHeaders } : {};
  const attempts = input.attempts ?? 0;

  return {
    source: {
      id: input.source?.id ?? null,
      name: input.source?.name ?? '',
      provider: input.source?.provider ?? 'generic',
    },
    endpoint: {
      id: input.endpoint?.id ?? '',
      url: input.endpoint?.url ?? '',
      drain_policy: input.endpoint?.drain_policy ?? 'fifo',
      batch_size: input.endpoint?.batch_size ?? null,
      batch_window_ms: input.endpoint?.batch_window_ms ?? null,
      dynamic: input.endpoint?.dynamic ?? false,
    },
    router: {
      id: input.router?.id ?? null,
      name: input.router?.name ?? '',
      endpoints: input.router?.endpoints,
    },
    workspace: {
      id: input.workspace?.id ?? 'ws_default',
      slug: input.workspace?.slug ?? 'default',
    },
    request: {
      headers,
      content_type: input.contentType ?? headers['content-type'] ?? null,
      received_at: receivedAt,
      raw_body: rawBody,
      query: input.query ?? '',
      signature_valid: sigValid,
    },
    event: {
      id: input.eventId ?? '',
      type: input.eventType ?? null,
      received_at: receivedAt,
      content_type: input.contentType ?? headers['content-type'] ?? null,
      signature_valid: sigValid,
    },
    delivery: {
      id: input.deliveryId ?? '',
      attempt: attempts + 1,
      attempts,
      is_batch: Boolean(input.isBatch),
      batch_size: input.batchSize ?? 1,
    },
    payload,
    headers,
  };
}
