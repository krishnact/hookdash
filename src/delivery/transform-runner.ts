import vm from 'node:vm';
import type { Pool } from 'pg';
import type { TransformSandboxMode } from '../organizations.js';

export const TRANSFORM_SETTINGS_KEY = 'transform_settings';

export interface TransformSandboxConfig {
  default_mode: TransformSandboxMode;
  vm_pool_max_per_org: number;
  vm_pool_max_uses: number;
  vm_pool_idle_ttl_ms: number;
}

export interface PooledVmStats {
  mode: TransformSandboxMode;
  active_orgs: number;
  total_contexts: number;
  hits: number;
  misses: number;
  recycles: number;
  errors: number;
  per_org: Array<{ organization_id: string; contexts: number }>;
}

export interface IsolatedTransformAdapter {
  name: string;
  run: (script: string, globals: Record<string, unknown>, timeoutMs: number) => unknown;
}

let isolatedAdapter: IsolatedTransformAdapter | null = null;

export function registerIsolatedTransformAdapter(adapter: IsolatedTransformAdapter | null): void {
  isolatedAdapter = adapter;
}

function parseMode(raw: unknown): TransformSandboxMode {
  if (raw === 'disabled' || raw === 'vm' || raw === 'vm-pool' || raw === 'isolated') return raw;
  return 'vm';
}

export function readEnvTransformSandboxConfig(env: NodeJS.ProcessEnv = process.env): TransformSandboxConfig {
  const maxPerOrg = Number(env.TRANSFORM_VM_POOL_MAX_PER_TENANT ?? env.TRANSFORM_VM_POOL_MAX_PER_ORG ?? '4');
  const maxUses = Number(env.TRANSFORM_VM_POOL_MAX_USES ?? '500');
  const idleTtlMs = Number(env.TRANSFORM_VM_POOL_IDLE_TTL_MS ?? '300000');
  return {
    default_mode: parseMode((env.TRANSFORM_SANDBOX_MODE ?? 'vm').trim().toLowerCase()),
    vm_pool_max_per_org: Number.isInteger(maxPerOrg) && maxPerOrg >= 1 && maxPerOrg <= 64 ? maxPerOrg : 4,
    vm_pool_max_uses: Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 100_000 ? maxUses : 500,
    vm_pool_idle_ttl_ms: Number.isFinite(idleTtlMs) && idleTtlMs >= 5_000 ? idleTtlMs : 300_000,
  };
}

let liveConfig: TransformSandboxConfig = readEnvTransformSandboxConfig();

export function getTransformSandboxConfig(): TransformSandboxConfig {
  return { ...liveConfig };
}

export async function initTransformSandboxConfig(db: Pool): Promise<TransformSandboxConfig> {
  const envCfg = readEnvTransformSandboxConfig();
  try {
    const res = await db.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1 LIMIT 1',
      [TRANSFORM_SETTINGS_KEY],
    );
    const raw = res.rows[0]?.value;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TransformSandboxConfig>;
      liveConfig = {
        default_mode: parseMode(parsed.default_mode ?? envCfg.default_mode),
        vm_pool_max_per_org:
          typeof parsed.vm_pool_max_per_org === 'number' && parsed.vm_pool_max_per_org >= 1 && parsed.vm_pool_max_per_org <= 64
            ? Math.floor(parsed.vm_pool_max_per_org)
            : envCfg.vm_pool_max_per_org,
        vm_pool_max_uses:
          typeof parsed.vm_pool_max_uses === 'number' && parsed.vm_pool_max_uses >= 1 && parsed.vm_pool_max_uses <= 100_000
            ? Math.floor(parsed.vm_pool_max_uses)
            : envCfg.vm_pool_max_uses,
        vm_pool_idle_ttl_ms:
          typeof parsed.vm_pool_idle_ttl_ms === 'number' && parsed.vm_pool_idle_ttl_ms >= 5_000
            ? Math.floor(parsed.vm_pool_idle_ttl_ms)
            : envCfg.vm_pool_idle_ttl_ms,
      };
      return getTransformSandboxConfig();
    }
  } catch {
    // Use env defaults if DB settings unavailable.
  }
  liveConfig = envCfg;
  return getTransformSandboxConfig();
}

export async function saveTransformSandboxConfig(
  db: Pool,
  next: Partial<TransformSandboxConfig>,
): Promise<TransformSandboxConfig> {
  const current = getTransformSandboxConfig();
  const merged: TransformSandboxConfig = {
    default_mode: next.default_mode ? parseMode(next.default_mode) : current.default_mode,
    vm_pool_max_per_org:
      next.vm_pool_max_per_org !== undefined
        ? Math.min(64, Math.max(1, Math.floor(next.vm_pool_max_per_org)))
        : current.vm_pool_max_per_org,
    vm_pool_max_uses:
      next.vm_pool_max_uses !== undefined
        ? Math.min(100_000, Math.max(1, Math.floor(next.vm_pool_max_uses)))
        : current.vm_pool_max_uses,
    vm_pool_idle_ttl_ms:
      next.vm_pool_idle_ttl_ms !== undefined
        ? Math.max(5_000, Math.floor(next.vm_pool_idle_ttl_ms))
        : current.vm_pool_idle_ttl_ms,
  };
  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [TRANSFORM_SETTINGS_KEY, JSON.stringify(merged)],
  );
  liveConfig = merged;
  return getTransformSandboxConfig();
}

interface PooledEntry {
  context: vm.Context;
  hasLodash: boolean;
  hasDayjs: boolean;
  uses: number;
  lastUsedAt: number;
}

const orgPools = new Map<string, PooledEntry[]>();
let poolHits = 0;
let poolMisses = 0;
let poolRecycles = 0;
let poolErrors = 0;

function evictExpired(entries: PooledEntry[], now: number): PooledEntry[] {
  const ttl = liveConfig.vm_pool_idle_ttl_ms;
  const fresh: PooledEntry[] = [];
  for (const e of entries) {
    if (now - e.lastUsedAt <= ttl) fresh.push(e);
    else poolRecycles++;
  }
  return fresh;
}

export function clearTransformVmPools(organizationId?: string): void {
  if (organizationId) {
    orgPools.delete(organizationId);
    return;
  }
  orgPools.clear();
}

export function getTransformPoolStats(): PooledVmStats {
  const perOrg: Array<{ organization_id: string; contexts: number }> = [];
  let total = 0;
  for (const [orgId, list] of orgPools.entries()) {
    perOrg.push({ organization_id: orgId, contexts: list.length });
    total += list.length;
  }
  return {
    mode: liveConfig.default_mode,
    active_orgs: perOrg.length,
    total_contexts: total,
    hits: poolHits,
    misses: poolMisses,
    recycles: poolRecycles,
    errors: poolErrors,
    per_org: perOrg,
  };
}

export function runInOrganizationVmPool(opts: {
  organizationId: string;
  script: vm.Script;
  timeoutMs: number;
  globals: Record<string, unknown>;
  initLibraries?: (ctx: vm.Context) => { hasLodash: boolean; hasDayjs: boolean };
  needsLodash: boolean;
  needsDayjs: boolean;
}): unknown {
  const now = Date.now();
  const list = evictExpired(orgPools.get(opts.organizationId) ?? [], now);
  orgPools.set(opts.organizationId, list);

  let entryIndex = list.findIndex(
    (e) => (!opts.needsLodash || e.hasLodash) && (!opts.needsDayjs || e.hasDayjs),
  );
  let entry: PooledEntry;
  if (entryIndex >= 0) {
    entry = list.splice(entryIndex, 1)[0];
    poolHits++;
  } else {
    poolMisses++;
    const ctx = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    const libs = opts.initLibraries ? opts.initLibraries(ctx) : { hasLodash: false, hasDayjs: false };
    entry = { context: ctx, hasLodash: libs.hasLodash, hasDayjs: libs.hasDayjs, uses: 0, lastUsedAt: now };
  }

  // Bind fresh per-invocation globals and clear them afterwards so delivery payloads never linger.
  const keys = Object.keys(opts.globals);
  for (const key of keys) {
    (entry.context as Record<string, unknown>)[key] = opts.globals[key];
  }

  let succeeded = false;
  try {
    const out = opts.script.runInContext(entry.context, { timeout: opts.timeoutMs });
    succeeded = true;
    return out;
  } catch (err) {
    poolErrors++;
    throw err;
  } finally {
    for (const key of keys) {
      delete (entry.context as Record<string, unknown>)[key];
    }
    entry.uses++;
    entry.lastUsedAt = Date.now();
    if (succeeded && entry.uses < liveConfig.vm_pool_max_uses) {
      const current = orgPools.get(opts.organizationId) ?? [];
      if (current.length < liveConfig.vm_pool_max_per_org) {
        current.push(entry);
        orgPools.set(opts.organizationId, current);
      } else {
        poolRecycles++;
      }
    } else {
      poolRecycles++;
    }
  }
}

export function resolveEffectiveTransformMode(orgOverride?: TransformSandboxMode | null): TransformSandboxMode {
  return orgOverride ?? liveConfig.default_mode;
}

export function getIsolatedTransformAdapter(): IsolatedTransformAdapter | null {
  return isolatedAdapter;
}
