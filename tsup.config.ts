import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'tsup';

function readCommitFromDotGit(): string | null {
  try {
    const gitDir = join(process.cwd(), '.git');
    const headPath = join(gitDir, 'HEAD');
    if (!existsSync(headPath)) return null;
    const head = readFileSync(headPath, 'utf8').trim();
    if (!head) return null;

    if (!head.startsWith('ref:')) {
      return /^[0-9a-f]{7,40}$/i.test(head) ? head : null;
    }

    const refName = head.replace(/^ref:\s*/, '').trim();
    const refPath = join(gitDir, refName);
    if (existsSync(refPath)) {
      const sha = readFileSync(refPath, 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha;
    }

    const packedRefsPath = join(gitDir, 'packed-refs');
    if (existsSync(packedRefsPath)) {
      const lines = readFileSync(packedRefsPath, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, ref] = line.trim().split(/\s+/);
        if (ref === refName && /^[0-9a-f]{7,40}$/i.test(sha)) {
          return sha;
        }
      }
    }
  } catch {
    // Ignore unreadable .git metadata
  }
  return null;
}

function readGitCommit(): { full: string; short: string } {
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

  // Works inside minimal Alpine Docker images even without the `git` CLI installed
  const dotGitSha = readCommitFromDotGit();
  if (dotGitSha) {
    return { full: dotGitSha, short: dotGitSha.slice(0, 7) };
  }

  try {
    const full = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
    const short = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
    if (full) {
      return { full, short: short || full.slice(0, 7) };
    }
  } catch {
    // .git directory unavailable (e.g. stripped Docker context)
  }
  return { full: 'unknown', short: 'unknown' };
}

const commit = readGitCommit();
const buildTime = new Date().toISOString();

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    worker: 'src/worker-main.ts',
    ingest: 'src/ingest-main.ts',
  },
  format: ['esm'],
  target: 'node26',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: true,
  dts: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
  define: {
    __GIT_COMMIT__: JSON.stringify(commit.full),
    __GIT_COMMIT_SHORT__: JSON.stringify(commit.short),
    __BUILD_TIME__: JSON.stringify(buildTime),
  },
  external: ['pg-native'],
  noExternal: [],
});
