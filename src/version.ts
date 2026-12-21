import { execSync } from 'node:child_process';

declare const __GIT_COMMIT__: string | undefined;
declare const __GIT_COMMIT_SHORT__: string | undefined;
declare const __BUILD_TIME__: string | undefined;

export interface BuildInfo {
  version: string;
  commit_sha: string;
  commit_short: string;
  build_time: string | null;
  node_version: string;
}

let cachedInfo: BuildInfo | null = null;

function resolveCommit(): { full: string; short: string } {
  // 1. Runtime env override (useful in Docker/Dokploy/CI)
  const envCommit =
    process.env.HOOKRELAY_GIT_COMMIT ||
    process.env.GIT_COMMIT ||
    process.env.COMMIT_SHA ||
    process.env.SOURCE_COMMIT ||
    process.env.GIT_SHA ||
    '';
  if (envCommit.trim()) {
    const clean = envCommit.trim();
    return { full: clean, short: clean.slice(0, 7) };
  }

  // 2. Build-time injected commit from tsup.config.ts
  const injectedFull = typeof __GIT_COMMIT__ === 'string' ? __GIT_COMMIT__ : '';
  const injectedShort = typeof __GIT_COMMIT_SHORT__ === 'string' ? __GIT_COMMIT_SHORT__ : '';
  if (injectedFull && injectedFull !== 'unknown') {
    return { full: injectedFull, short: injectedShort || injectedFull.slice(0, 7) };
  }

  // 3. Fallback to live git command (e.g. running under `tsx` dev mode)
  try {
    const full = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
    if (full) {
      return { full, short: full.slice(0, 7) };
    }
  } catch {
    // Ignore when git or .git is unavailable
  }

  return { full: 'unknown', short: 'unknown' };
}

export function getBuildInfo(): BuildInfo {
  if (cachedInfo) return cachedInfo;
  const commit = resolveCommit();
  const buildTime =
    typeof __BUILD_TIME__ === 'string' && __BUILD_TIME__.length > 0 ? __BUILD_TIME__ : null;

  cachedInfo = {
    version: '0.2.0',
    commit_sha: commit.full,
    commit_short: commit.short,
    build_time: buildTime,
    node_version: process.version,
  };
  return cachedInfo;
}

export function resetBuildInfoCacheForTests(): void {
  cachedInfo = null;
}
