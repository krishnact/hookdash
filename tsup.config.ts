import { execSync } from 'node:child_process';
import { defineConfig } from 'tsup';

function readGitCommit(): { full: string; short: string } {
  const envCommit =
    process.env.HOOKDASH_GIT_COMMIT ||
    process.env.GIT_COMMIT ||
    process.env.COMMIT_SHA ||
    '';
  if (envCommit.trim()) {
    const clean = envCommit.trim();
    return { full: clean, short: clean.slice(0, 7) };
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
  },
  format: ['esm'],
  target: 'node20',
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
