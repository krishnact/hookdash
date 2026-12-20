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
}

/**
 * Validate transform script syntax without executing it.
 * Returns null when valid, or an error message string when invalid.
 */
export function validateTransformScript(script: string): string | null {
  if (script.length > MAX_TRANSFORM_SCRIPT_LENGTH) {
    return `transform_script must be ${MAX_TRANSFORM_SCRIPT_LENGTH} characters or fewer.`;
  }
  try {
    new vm.Script(`(function(){\n"use strict";\n${script}\n})()`);
    return null;
  } catch (err) {
    return `Invalid transform_script syntax: ${(err as Error).message}`;
  }
}

/**
 * Execute a user-defined JavaScript transform script inside an isolated VM context
 * with a strict 50ms timeout.
 *
 * Available variables: `payload`, `headers`, `event_type`, `source_name`.
 * - Return a new payload value (object/array/primitive) to replace the body.
 * - Return `{ payload, headers }` to replace both payload and headers.
 * - Return `undefined` to keep the original payload (and any header edits).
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

  const compiled = new vm.Script(`(function(){\n"use strict";\n${script}\n})()`);
  const result = compiled.runInContext(context, { timeout: TRANSFORM_TIMEOUT_MS });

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
  };
}
