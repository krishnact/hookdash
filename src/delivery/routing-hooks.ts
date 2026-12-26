import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DeliveryTemplateContext } from './templates.js';

export type RoutingHookPhase = 'pre-routing' | 'post-routing';

export interface RoutingHookInput {
  body: string;
  headers: Record<string, string>;
  query: string;
  eventType: string | null;
  sourceName: string;
  context: Partial<DeliveryTemplateContext>;
  platform: {
    eventRegistry: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  };
}

export interface RoutingHookResult extends RoutingHookInput {
  endpointIds?: string[];
}

type RoutingHook = (
  input: RoutingHookInput,
) => RoutingHookResult | Partial<RoutingHookResult> | void | Promise<RoutingHookResult | Partial<RoutingHookResult> | void>;

interface CachedHookEntry {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  hook: RoutingHook;
}

const hookModuleCache = new Map<string, CachedHookEntry>();

export function clearRoutingHookCache(): void {
  hookModuleCache.clear();
}

function hooksDirectory(): string {
  return resolve(process.env.HOOKRELAY_HOOKS_DIR || 'config/hooks');
}

async function statIfExists(filePath: string): Promise<{ mtimeNs: bigint; ctimeNs: bigint; size: bigint; ino: bigint } | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return { mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size, ino: info.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function hookFile(
  phase: RoutingHookPhase,
  routerName?: string,
): Promise<{ path: string; stat: { mtimeNs: bigint; ctimeNs: bigint; size: bigint; ino: bigint } } | null> {
  const directory = hooksDirectory();
  if (routerName && /^[a-z0-9-]+$/.test(routerName)) {
    const routerPath = resolve(directory, `${routerName}.${phase}.js`);
    const routerStat = await statIfExists(routerPath);
    if (routerStat) return { path: routerPath, stat: routerStat };
  }

  const defaultPath = resolve(directory, `${phase}.js`);
  const defaultStat = await statIfExists(defaultPath);
  if (defaultStat) return { path: defaultPath, stat: defaultStat };
  return null;
}

function normalizeOutput(
  phase: RoutingHookPhase,
  input: RoutingHookInput,
  output: unknown,
): RoutingHookResult {
  if (output === undefined) return input;
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw new Error('Routing hook must return an object or undefined.');
  }
  const returned = output as Partial<RoutingHookResult>;
  const eventType = Object.prototype.hasOwnProperty.call(returned, 'eventType')
    ? returned.eventType
    : input.eventType;
  let endpointIds: string[] | undefined;
  if (Object.prototype.hasOwnProperty.call(returned, 'endpointIds')) {
    if (!Array.isArray(returned.endpointIds) || returned.endpointIds.some((id) => typeof id !== 'string' || !id.trim())) {
      throw new Error('Routing hook endpointIds must be an array of non-empty strings.');
    }
    if (phase === 'post-routing') {
      throw new Error('Post-routing hooks cannot change endpointIds.');
    }
    endpointIds = returned.endpointIds;
  }
  const result = {
    ...input,
    body: returned.body ?? input.body,
    headers: returned.headers ?? input.headers,
    query: returned.query ?? input.query,
    eventType,
  };
  if (typeof result.body !== 'string') throw new Error('Routing hook body must be a string.');
  if (
    !result.headers ||
    typeof result.headers !== 'object' ||
    Array.isArray(result.headers) ||
    Object.values(result.headers).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Routing hook headers must be an object of string values.');
  }
  if (typeof result.query !== 'string') throw new Error('Routing hook query must be a string.');
  if (eventType !== null && typeof eventType !== 'string') {
    throw new Error('Routing hook eventType must be a string or null.');
  }
  if (phase === 'post-routing' && eventType !== input.eventType) {
    throw new Error('Post-routing hooks cannot change eventType.');
  }
  return {
    ...result,
    eventType,
    sourceName: input.sourceName,
    context: input.context,
    platform: input.platform,
    ...(endpointIds === undefined ? {} : { endpointIds }),
  };
}

export async function runRoutingHook(
  phase: RoutingHookPhase,
  routerName: string,
  input: RoutingHookInput,
): Promise<RoutingHookResult | undefined> {
  const resolved = await hookFile(phase, routerName);
  if (!resolved) return undefined;

  const { path: filePath, stat: fileStat } = resolved;
  const cached = hookModuleCache.get(filePath);
  let hookFn: RoutingHook;
  if (
    cached &&
    cached.mtimeNs === fileStat.mtimeNs &&
    cached.ctimeNs === fileStat.ctimeNs &&
    cached.size === fileStat.size &&
    cached.ino === fileStat.ino
  ) {
    hookFn = cached.hook;
  } else {
    const source = await readFile(filePath, 'utf8');
    const contentHash = createHash('sha256').update(source).digest('hex');
    const moduleUrl = `${pathToFileURL(filePath).href}?updated=${contentHash}`;
    const hookModule = (await import(moduleUrl)) as { default?: RoutingHook };
    if (typeof hookModule.default !== 'function') {
      throw new Error(`Routing hook "${filePath}" must have a default-exported function.`);
    }
    hookFn = hookModule.default;
    hookModuleCache.set(filePath, { ...fileStat, hook: hookFn });
  }

  const output = await hookFn(input);
  return normalizeOutput(phase, input, output);
}
